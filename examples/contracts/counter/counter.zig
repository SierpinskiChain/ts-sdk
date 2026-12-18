/// Counter — a minimal Sierpinski WASM contract.
///
/// Host ABI (fixed by the node):
///   - caller `.sp` address is written at linear-memory offset 0
///   - pipe-delimited args are written at offset 32
///   - output bytes are read from offset 256 (NUL-terminated, max 256 bytes)
///   - an exported method takes no parameters and returns an i32 status
///     (0 = success, anything else is an error code)
///
/// Storage keys:
///   count -> decimal ASCII
///
/// Build:
///   zig build-exe -target wasm32-freestanding -O ReleaseSmall -fno-entry \
///     -rdynamic --export=increment --export=reset --export=query_count \
///     counter.zig -femit-bin=counter.wasm
///
/// `query_count` exists for callers that want the value in the output buffer;
/// the cheaper read path is `queryContract({ key: "count" })`.
extern "env" fn host_getCaller() i32;
extern "env" fn host_read(key_ptr: i32, key_len: i32, out_ptr: i32) i32;
extern "env" fn host_write(key_ptr: i32, key_len: i32, val_ptr: i32, val_len: i32) i32;

const OUT: usize = 256;
const SCRATCH: usize = 512;
const VALUE: usize = 768;
const KEY = "count";

fn ptr(offset: usize) [*]u8 {
    return @ptrFromInt(offset);
}

fn parseU64(s: []const u8) u64 {
    var result: u64 = 0;
    for (s) |c| {
        if (c < '0' or c > '9') break;
        result = result * 10 + (@as(u64, @intCast(c)) - '0');
    }
    return result;
}

fn formatU64(n: u64, buf: []u8) []const u8 {
    if (n == 0) {
        buf[0] = '0';
        return buf[0..1];
    }
    var tmp = n;
    var len: usize = 0;
    while (tmp > 0) : (len += 1) {
        buf[len] = @intCast('0' + (tmp % 10));
        tmp /= 10;
    }
    var i: usize = 0;
    var j = len - 1;
    while (i < j) : ({
        i += 1;
        j -= 1;
    }) {
        const t = buf[i];
        buf[i] = buf[j];
        buf[j] = t;
    }
    return buf[0..len];
}

fn readCount() u64 {
    const n = host_read(@intCast(@intFromPtr(KEY)), KEY.len, @intCast(SCRATCH));
    if (n <= 0) return 0;
    return parseU64(ptr(SCRATCH)[0..@intCast(n)]);
}

fn writeCount(n: u64) void {
    var buf: [20]u8 = undefined;
    const s = formatU64(n, &buf);
    _ = host_write(
        @intCast(@intFromPtr(KEY)),
        KEY.len,
        @intCast(@intFromPtr(s.ptr)),
        @intCast(s.len),
    );
}

fn setOutput(n: u64) void {
    var buf: [20]u8 = undefined;
    const s = formatU64(n, &buf);
    const out = ptr(OUT);
    @memcpy(out[0..s.len], s);
    out[s.len] = 0;
}

export fn increment() i32 {
    const next = readCount() + 1;
    writeCount(next);
    setOutput(next);
    return 0;
}

export fn reset() i32 {
    writeCount(0);
    setOutput(0);
    return 0;
}

export fn query_count() i32 {
    setOutput(readCount());
    return 0;
}
