/**
 * LUA SCRIPTS. A script runs to completion inside Redis with nothing interleaved, which is what
 * makes each queue operation atomic across the several keys it touches.
 *
 * Data layout for a queue called NAME (prefix p = "q:{NAME}:"; the {NAME} hash tag keeps every key
 * of one queue in one Redis Cluster slot):
 *
 *   p.."wait"     ZSET  jobId -> runAtMs     jobs waiting to run (delayed jobs simply have a future score)
 *   p.."active"   ZSET  jobId -> deadlineMs  jobs a worker has claimed; past the deadline = presumed crashed
 *   p.."dead"     ZSET  jobId -> failedAtMs  dead-letter queue
 *   p.."job:"..id HASH  type, payload, attempts, maxAttempts, lastError, enqueuedAt
 *   p.."dedupe:"..key STRING jobId (PX ttl)  dedupe keys
 *
 * TIME comes from Redis (`TIME`), so workers on machines with different clocks agree.
 * FENCING: `attempts` doubles as a claim token. Every claim increments it, and ack/fail/extend
 * only act if the caller's attempt number is still the current one. A worker that stalled past its
 * deadline (job re-claimed by another worker) therefore cannot ack or fail the job it no longer owns.
 */
const NOW = `
local function now_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
`;

/** ARGV: prefix, id, type, payload, delayMs, maxAttempts, dedupeKey ('' = none), dedupeTtlMs. Returns {1, id} or {0, existingId}. */
export const ENQUEUE = `${NOW}
local p = ARGV[1]
if ARGV[7] ~= '' then
  local existing = redis.call('GET', p .. 'dedupe:' .. ARGV[7])
  if existing then return {0, existing} end
end
local now = now_ms()
local id = ARGV[2]
redis.call('HSET', p .. 'job:' .. id, 'type', ARGV[3], 'payload', ARGV[4], 'attempts', 0, 'maxAttempts', ARGV[6], 'enqueuedAt', now)
redis.call('ZADD', p .. 'wait', now + tonumber(ARGV[5]), id)
if ARGV[7] ~= '' then
  redis.call('SET', p .. 'dedupe:' .. ARGV[7], id, 'PX', tonumber(ARGV[8]))
end
return {1, id}
`;

/**
 * ARGV: prefix, limit, visibilityMs. Returns a flat list [id, attempt, type, payload, ...].
 * Step 1 recovers crashed workers' jobs (deadline passed): back to wait, or to the DLQ if they
 * already used all their attempts. Step 2 claims due jobs.
 */
export const CLAIM = `${NOW}
local p = ARGV[1]
local limit = tonumber(ARGV[2])
local vis = tonumber(ARGV[3])
local now = now_ms()

local expired = redis.call('ZRANGEBYSCORE', p .. 'active', '-inf', now, 'LIMIT', 0, 100)
for _, id in ipairs(expired) do
  redis.call('ZREM', p .. 'active', id)
  local key = p .. 'job:' .. id
  local attempts = tonumber(redis.call('HGET', key, 'attempts'))
  if attempts then
    local max = tonumber(redis.call('HGET', key, 'maxAttempts'))
    redis.call('HSET', key, 'lastError', 'visibility timeout (worker presumed crashed)')
    if attempts >= max then
      redis.call('ZADD', p .. 'dead', now, id)
    else
      redis.call('ZADD', p .. 'wait', now, id)
    end
  end
end

local out = {}
local due = redis.call('ZRANGEBYSCORE', p .. 'wait', '-inf', now, 'LIMIT', 0, limit)
for _, id in ipairs(due) do
  redis.call('ZREM', p .. 'wait', id)
  local key = p .. 'job:' .. id
  if redis.call('EXISTS', key) == 1 then
    local attempt = redis.call('HINCRBY', key, 'attempts', 1)
    redis.call('ZADD', p .. 'active', now + vis, id)
    out[#out + 1] = id
    out[#out + 1] = attempt
    out[#out + 1] = redis.call('HGET', key, 'type')
    out[#out + 1] = redis.call('HGET', key, 'payload')
  end
end
return out
`;

/** Common guard: the caller must still own the job (same attempt, still active). */
const OWNS = `
local function owns(p, id, attempt)
  if tonumber(redis.call('HGET', p .. 'job:' .. id, 'attempts')) ~= tonumber(attempt) then return false end
  return redis.call('ZSCORE', p .. 'active', id) ~= false
end
`;

/** ARGV: prefix, id, attempt. Returns 1 if acked, 0 if the caller no longer owns the job. */
export const ACK = `${OWNS}
local p = ARGV[1]
if not owns(p, ARGV[2], ARGV[3]) then return 0 end
redis.call('ZREM', p .. 'active', ARGV[2])
redis.call('DEL', p .. 'job:' .. ARGV[2])
return 1
`;

/**
 * ARGV: prefix, id, attempt, error, retryDelayMs (-1 = do not retry, go straight to the DLQ).
 * Returns 0 (not owner), 1 (scheduled for retry) or 2 (moved to the DLQ).
 */
export const FAIL = `${NOW}${OWNS}
local p = ARGV[1]
local id = ARGV[2]
if not owns(p, id, ARGV[3]) then return 0 end
local key = p .. 'job:' .. id
local now = now_ms()
redis.call('ZREM', p .. 'active', id)
redis.call('HSET', key, 'lastError', ARGV[4])
local delay = tonumber(ARGV[5])
if delay < 0 or tonumber(ARGV[3]) >= tonumber(redis.call('HGET', key, 'maxAttempts')) then
  redis.call('ZADD', p .. 'dead', now, id)
  return 2
end
redis.call('ZADD', p .. 'wait', now + delay, id)
return 1
`;

/** ARGV: prefix, id, attempt, visibilityMs. Heartbeat for long jobs. Returns 1 or 0 (not owner). */
export const EXTEND = `${NOW}${OWNS}
local p = ARGV[1]
if not owns(p, ARGV[2], ARGV[3]) then return 0 end
redis.call('ZADD', p .. 'active', now_ms() + tonumber(ARGV[4]), ARGV[2])
return 1
`;

/**
 * ARGV: prefix, id, attempt. Hand a claimed job back untouched (graceful shutdown): it becomes
 * runnable immediately and the attempt is not counted, because it never really ran to completion.
 */
export const RELEASE = `${NOW}${OWNS}
local p = ARGV[1]
if not owns(p, ARGV[2], ARGV[3]) then return 0 end
redis.call('ZREM', p .. 'active', ARGV[2])
redis.call('HINCRBY', p .. 'job:' .. ARGV[2], 'attempts', -1)
redis.call('ZADD', p .. 'wait', now_ms(), ARGV[2])
return 1
`;

/** ARGV: prefix, id. Move a dead job back to the waiting set with a fresh attempt budget. */
export const RETRY_DEAD = `${NOW}
local p = ARGV[1]
if redis.call('ZREM', p .. 'dead', ARGV[2]) == 0 then return 0 end
redis.call('HSET', p .. 'job:' .. ARGV[2], 'attempts', 0)
redis.call('ZADD', p .. 'wait', now_ms(), ARGV[2])
return 1
`;
