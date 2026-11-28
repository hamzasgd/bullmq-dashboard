// Lua scripts run inside Redis with EVAL.

// Reads three requested fields per job inside Redis, so a large payload never
// crosses the network just to read an id. KEYS = job hashes,
// ARGV = [path1, path2, path3]. A path is a dotted path into the decoded
// `data`, or a special token (see profiles.js):
//   @name  the job's `name` field
//   @data  SHA-1 of the raw `data` string (identical payloads match)
// Returns a flat array: [a1, b1, c1, a2, b2, c2, ...], '' for a missing value.
// Must stay in step with extractJobFields' HGET fallback (redis.test.js).
export const FIELD_EXTRACT_SCRIPT = `
local function walk(obj, path)
  if path == '' then return nil end
  local cur = obj
  for part in string.gmatch(path, '[^.]+') do
    if type(cur) ~= 'table' then return nil end
    cur = cur[part]
  end
  return cur
end

local function str(v)
  if v == nil then return '' end
  local t = type(v)
  if t == 'string' then return v end
  if t == 'number' then
    if v == math.floor(v) then return string.format('%.0f', v) end
    return tostring(v)
  end
  if t == 'boolean' then if v then return 'true' else return 'false' end end
  return ''
end

local res = {}
for i = 1, #KEYS do
  local fields = redis.call('HMGET', KEYS[i], 'data', 'name')
  local data, name = fields[1], fields[2]
  local obj, decoded = nil, false

  local function read(path)
    if path == '@name' then
      if name then return name end
      return ''
    end
    if path == '@data' then
      if data and data ~= '' then return redis.sha1hex(data) end
      return ''
    end
    if path == '' or not data then return '' end
    if not decoded then
      decoded = true
      local ok, parsed = pcall(cjson.decode, data)
      if ok and type(parsed) == 'table' then obj = parsed end
    end
    if obj == nil then return '' end
    return str(walk(obj, path))
  end

  res[#res + 1] = read(ARGV[1])
  res[#res + 1] = read(ARGV[2])
  res[#res + 1] = read(ARGV[3])
end
return res
`;
