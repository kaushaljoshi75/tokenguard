-- Atomic Token Bucket Rate Limiter
-- KEYS[1] = bucket hash key (e.g., rl:tb:{userId})
-- ARGV[1] = capacity (maximum tokens)
-- ARGV[2] = refill_rate (tokens per millisecond)
-- ARGV[3] = requested tokens (default 1)

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local requested = tonumber(ARGV[3]) or 1

-- Use Redis server time to avoid clock skew across distributed gateway nodes
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local state = redis.call('HMGET', key, 'tokens', 'last_refill')
local tokens = tonumber(state[1])
local last_refill = tonumber(state[2])

if tokens == nil or last_refill == nil then
  tokens = capacity
  last_refill = now
else
  local elapsed = math.max(0, now - last_refill)
  local refilled = elapsed * refill_rate
  tokens = math.min(capacity, tokens + refilled)
  last_refill = now
end

-- Idle TTL equals the exact duration needed to refill an empty bucket back to capacity
local idle_ttl_ms = math.max(1, math.ceil(capacity / refill_rate))

if tokens < requested then
  local retry_after_ms = 0
  if refill_rate > 0 then
    retry_after_ms = math.ceil((requested - tokens) / refill_rate)
  end
  if state[1] ~= nil then
    redis.call('HSET', key, 'tokens', string.format('%.6f', tokens), 'last_refill', tostring(last_refill))
    redis.call('PEXPIRE', key, idle_ttl_ms)
  end
  return { 0, math.floor(tokens * 1000) / 1000, retry_after_ms }
end

tokens = tokens - requested
redis.call('HSET', key, 'tokens', string.format('%.6f', tokens), 'last_refill', tostring(last_refill))
redis.call('PEXPIRE', key, idle_ttl_ms)

return { 1, math.floor(tokens * 1000) / 1000, 0 }
