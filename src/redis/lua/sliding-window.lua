-- Sliding Window Log Rate Limiter (ZSET baseline)
-- KEYS[1] = zset key (e.g., rl:sw:{userId})
-- ARGV[1] = capacity (max requests allowed per window)
-- ARGV[2] = window_ms (window size in milliseconds)
-- ARGV[3] = unique member id (prevents member collisions within the same ms)

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local member_id = ARGV[3]

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local window_start = now - window_ms

redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)
local current_count = redis.call('ZCARD', key)

if current_count >= capacity then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_after_ms = window_ms
  if oldest[2] ~= nil then
    retry_after_ms = math.max(1, math.ceil(tonumber(oldest[2]) + window_ms - now))
  end
  redis.call('PEXPIRE', key, window_ms)
  return { 0, 0, retry_after_ms }
end

redis.call('ZADD', key, now, member_id)
redis.call('PEXPIRE', key, window_ms)

local remaining = capacity - (current_count + 1)
return { 1, remaining, 0 }
