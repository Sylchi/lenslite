/**
 * Minimal C/C++ preprocessor for the pure-JS Skia pipeline.
 *
 * It resolves `#include` recursively, evaluates conditional compilation for the
 * selected target, and records object-like macros. It does not perform
 * full function-like macro expansion (the parser/codegen tolerate those as
 * no-ops), but simple numeric constants are substituted textually so values
 * such as `SK_Scalar1` keep their meaning.
 *
 * The goal is permissive ingestion of large real-world trees, not conformance:
 * missing includes and unparsable conditions degrade to "skip/include nothing".
 */

import { basename, dirname, resolve } from '../platform/path.js';
import { flag } from '../debug.js';
import { resolveTarget } from '../target/index.js';
import { chooseWorkspace, loadWorkspace, memoryWorkspace } from './workspace.js';
import { expandMacros, hasOpenMacroCall, parseFunctionMacro } from './cppmacro.js';
import { SURFACE_BUILTIN, WAYLAND_IMPL } from '../surface/wayland.js';

/**
 * True when `raw` starts with a conventional include guard or `#pragma once`.
 * A header may contain `#ifndef` deeper down (X-macro headers do this to build
 * one enum per include), so only the first directive counts. Treating those as
 * guarded would suppress the second include and leave constants undefined.
 * @param {string} raw
 */
function isIncludeGuarded(raw) {
  const head = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const m = /^\s*#\s*(pragma\s+once\b|ifndef\s+([A-Za-z_]\w*))/.exec(head);
  if (!m) return false;
  if (m[1].startsWith('pragma')) return true;
  const guard = m[2];
  return new RegExp(`^\\s*#\\s*define\\s+${guard}\\b`, 'm').test(head);
}

/**
 * Net change in grouping depth for one line of C/C++ source. Strings and
 * comments are ignored so braces inside them do not affect the count.
 * @param {string} text @returns {number}
 */
function bracketDepthDelta(text) {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
        if (text[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') break;
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    i++;
  }
  return depth;
}

/** Two-character operators recognised by the condition tokenizer. */
const CONDITION_TWO_CHAR_OPS = new Set([
  '<<', '>>', '<=', '>=', '==', '!=', '&&', '||',
]);

/** One-character operators recognised by the condition tokenizer. */
const CONDITION_ONE_CHAR_OPS = new Set([
  '(', ')', '!', '~', '-', '+', '*', '/', '%', '<', '>', '&', '|', '^', '?', ':',
]);

/** Target-independent predefined macros. Architecture macros come from the
 * target registry; size macros describe the current 64-bit MIR data model. */
const DEFAULT_DEFINES = {
  __linux__: '1',
  __unix__: '1',
  __ELF__: '1',
  __GNUC__: '13',
  __GNUC_MINOR__: '2',
  __SIZEOF_POINTER__: '8',
  __SIZEOF_LONG__: '8',
  __SIZEOF_INT__: '4',
  __SIZEOF_LONG_LONG__: '8',
  __SIZEOF_SHORT__: '2',
  __SIZEOF_FLOAT__: '4',
  __SIZEOF_DOUBLE__: '8',
  __SIZEOF_LONG_DOUBLE__: '16',
  __SIZEOF_SIZE_T__: '8',
  __SIZEOF_PTRDIFF_T__: '8',
  __SIZEOF_WCHAR_T__: '4',
  __CHAR_BIT__: '8',
  // Endianness macros from the GCC/Clang predefined set. Absl's config.h
  // derives ABSL_IS_LITTLE_ENDIAN from these; without them it selects the
  // `#error` branch and struct layouts lose their fields.
  __BYTE_ORDER__: '1234',
  __ORDER_LITTLE_ENDIAN__: '1234',
  __ORDER_BIG_ENDIAN__: '4321',
  __LITTLE_ENDIAN__: '1',
  __STDC__: '1',
  __STDC_VERSION__: '201112L',
  __cplusplus: '201703L',
  // Standard integer limits normally supplied by <limits.h>. V8 headers use
  // them in constexpr initialisers without always including that header.
  CHAR_BIT: '8',
  INT_MAX: '2147483647',
  INT_MIN: '(-2147483647 - 1)',
  UINT_MAX: '0xffffffffU',
  LONG_MAX: '9223372036854775807L',
  LONG_MIN: '(-9223372036854775807L - 1)',
  ULONG_MAX: '0xffffffffffffffffUL',
  LLONG_MAX: '9223372036854775807LL',
  LLONG_MIN: '(-9223372036854775807LL - 1)',
  ULLONG_MAX: '0xffffffffffffffffULL',
  SIZE_MAX: '0xffffffffffffffffULL',
  PTRDIFF_MAX: '9223372036854775807L',
  INT8_MAX: '127',
  INT8_MIN: '(-127 - 1)',
  INT16_MAX: '32767',
  INT16_MIN: '(-32767 - 1)',
  INT32_MAX: '2147483647',
  INT32_MIN: '(-2147483647 - 1)',
  INT64_MAX: '9223372036854775807LL',
  INT64_MIN: '(-9223372036854775807LL - 1)',
  UINT8_MAX: '0xffU',
  UINT16_MAX: '0xffffU',
  UINT32_MAX: '0xffffffffU',
  UINT64_MAX: '0xffffffffffffffffULL',
  SSIZE_MAX: '9223372036854775807L',
  UCHAR_MAX: '255',
  SCHAR_MAX: '127',
  SCHAR_MIN: '(-127 - 1)',
  SHRT_MAX: '32767',
  SHRT_MIN: '(-32767 - 1)',
  USHRT_MAX: '65535',
  PATH_MAX: '4096',
  FILENAME_MAX: '4096',
  NAME_MAX: '255',
  PIPE_BUF: '4096',
  IOV_MAX: '1024',
  ARG_MAX: '131072',
  HOST_NAME_MAX: '64',
  LOGIN_NAME_MAX: '256',
  SK_BUILD_FOR_UNIX: '1',
  __KERNEL__: '1',
  __is_constexpr: '0',
  // POSIX constants normally supplied by <fcntl.h>, <unistd.h>, <errno.h> and
  // <stdio.h>. The workspace has no system headers, and macros from a header
  // included as a separate translation unit are not visible to its includer,
  // so the predefined map is the reliable home for these.
  O_RDONLY: '0', O_WRONLY: '1', O_RDWR: '2',
  O_CREAT: '0100', O_EXCL: '0200', O_TRUNC: '01000', O_APPEND: '02000',
  O_NONBLOCK: '04000', O_CLOEXEC: '02000000', O_LARGEFILE: '0',
  O_BINARY: '0',
  F_GETFD: '1', F_SETFD: '2', F_GETFL: '3', F_SETFL: '4',
  SEEK_SET: '0', SEEK_CUR: '1', SEEK_END: '2', EOF: '(-1)',
  NAN: '(0.0/0.0)', INFINITY: '(1.0/0.0)', HUGE_VAL: '(1.0/0.0)',
  EPERM: '1', ENOENT: '2', ESRCH: '3', EINTR: '4', EAGAIN: '11', EWOULDBLOCK: '11',
  EIO: '5', ENXIO: '6', E2BIG: '7', ENOEXEC: '8', EBADF: '9', ECHILD: '10',
  ENOMEM: '12', EACCES: '13', EFAULT: '14', ENOTBLK: '15', EBUSY: '16',
  EEXIST: '17', EXDEV: '18', ENODEV: '19', ENOTDIR: '20', EISDIR: '21',
  EINVAL: '22', ENFILE: '23', EMFILE: '24', ENOTTY: '25', ETXTBSY: '26',
  EFBIG: '27', ENOSPC: '28', ESPIPE: '29', EROFS: '30', EMLINK: '31',
  EPIPE: '32', EDOM: '33', ERANGE: '34', ENOSYS: '38', ENOTEMPTY: '39',
  ELOOP: '40', ENAMETOOLONG: '36', ENOTSUP: '95', EOPNOTSUPP: '95',
  ETIMEDOUT: '110', ECONNREFUSED: '111', ENOTCONN: '107',
  // Socket constants from <sys/socket.h>, <netinet/in.h> and <netinet/tcp.h>
  // (Linux values). libuv switches on these throughout its networking code.
  AF_UNSPEC: '0', AF_UNIX: '1', AF_INET: '2', AF_INET6: '10', AF_PACKET: '17',
  PF_UNSPEC: '0', PF_UNIX: '1', PF_INET: '2', PF_INET6: '10', PF_PACKET: '17',
  SOCK_STREAM: '1', SOCK_DGRAM: '2', SOCK_RAW: '3', SOCK_SEQPACKET: '5',
  SOCK_NONBLOCK: '04000', SOCK_CLOEXEC: '02000000',
  IPPROTO_IP: '0', IPPROTO_ICMP: '1', IPPROTO_TCP: '6', IPPROTO_UDP: '17',
  IPPROTO_IPV6: '41',
  SOL_SOCKET: '1', SOL_IP: '0', SOL_IPV6: '41', SOL_TCP: '6', SOL_UDP: '17',
  SHUT_RD: '0', SHUT_WR: '1', SHUT_RDWR: '2',
  MSG_OOB: '1', MSG_PEEK: '2', MSG_DONTROUTE: '4', MSG_CTRUNC: '8',
  MSG_TRUNC: '0x20', MSG_DONTWAIT: '0x40', MSG_EOR: '0x80',
  MSG_WAITALL: '0x100', MSG_ERRQUEUE: '0x200', MSG_NOSIGNAL: '0x4000',
  MSG_CMSG_CLOEXEC: '0x40000000',
  SO_DEBUG: '1', SO_REUSEADDR: '2', SO_TYPE: '3', SO_ERROR: '4',
  SO_DONTROUTE: '5', SO_BROADCAST: '6', SO_SNDBUF: '7', SO_RCVBUF: '8',
  SO_KEEPALIVE: '9', SO_OOBINLINE: '10', SO_LINGER: '13', SO_REUSEPORT: '15',
  SO_RCVLOWAT: '18', SO_SNDLOWAT: '19', SO_RCVTIMEO: '20', SO_SNDTIMEO: '21',
  SO_PROTOCOL: '38', SO_DOMAIN: '39',
  IP_TTL: '2', IP_RECVERR: '11', IP_MULTICAST_IF: '32',
  IP_MULTICAST_TTL: '33', IP_MULTICAST_LOOP: '34', IP_ADD_MEMBERSHIP: '35',
  IP_DROP_MEMBERSHIP: '36', IP_ADD_SOURCE_MEMBERSHIP: '39',
  IP_DROP_SOURCE_MEMBERSHIP: '40',
  IPV6_UNICAST_HOPS: '16', IPV6_MULTICAST_IF: '17',
  IPV6_MULTICAST_HOPS: '18', IPV6_MULTICAST_LOOP: '19',
  IPV6_JOIN_GROUP: '20', IPV6_LEAVE_GROUP: '21', IPV6_V6ONLY: '26',
  TCP_NODELAY: '1', TCP_KEEPIDLE: '4', TCP_KEEPINTVL: '5', TCP_KEEPCNT: '6',
  AI_PASSIVE: '1', AI_CANONNAME: '2', AI_NUMERICHOST: '4',
  AI_V4MAPPED: '8', AI_ALL: '0x10', AI_ADDRCONFIG: '0x20',
  AI_NUMERICSERV: '0x400',
  SIGHUP: '1', SIGINT: '2', SIGQUIT: '3', SIGILL: '4', SIGTRAP: '5',
  SIGABRT: '6', SIGBUS: '7', SIGFPE: '8', SIGKILL: '9', SIGUSR1: '10',
  SIGSEGV: '11', SIGUSR2: '12', SIGPIPE: '13', SIGALRM: '14', SIGTERM: '15',
  SIGCHLD: '17', SIGCONT: '18', SIGSTOP: '19', SIGTSTP: '20', SIGTTIN: '21',
  SIGTTOU: '22', SIGWINCH: '28',
  SIG_DFL: '0', SIG_IGN: '1', SIG_ERR: '(-1)',
  S_IFMT: '0170000', S_IFSOCK: '0140000', S_IFLNK: '0120000',
  S_IFREG: '0100000', S_IFBLK: '0060000', S_IFDIR: '0040000',
  S_IFCHR: '0020000', S_IFIFO: '0010000', S_ISUID: '04000',
  S_ISGID: '02000', S_ISVTX: '01000', S_IRWXU: '0700', S_IRUSR: '0400',
  S_IWUSR: '0200', S_IXUSR: '0100', S_IRWXG: '070', S_IRGRP: '040',
  S_IWGRP: '020', S_IXGRP: '010', S_IRWXO: '07', S_IROTH: '04',
  S_IWOTH: '02', S_IXOTH: '01',
  WNOHANG: '1', WUNTRACED: '2', WCONTINUED: '8',
  NI_NUMERICHOST: '1', NI_NUMERICSERV: '2', NI_NOFQDN: '4',
  NI_NAMEREQD: '8', NI_DGRAM: '0x10', NI_MAXHOST: '1025', NI_MAXSERV: '32',
};

const SIMD_ON = flag('ENABLE_SIMD');

/**
 * Optional SIMD feature macros. The scalar back ends never emit vector code,
 * so these stay off unless MSR_ENABLE_SIMD=1: defining them pulls
 * `_mm_*`/`v*_*` intrinsics into sources where the plain byte loop in the
 * `#else` branch compiles correctly.
 */
const SIMD_DEFINES = {
  aarch64: { __ARM_NEON: '1', __ARM_NEON__: '1' },
  x86_64: { __SSE4_2__: '1' },
  wasm32: { __wasm_simd128__: '1' },
};

/** Architecture macros come from the target registry. */
function targetDefines(name) {
  const target = resolveTarget(name);
  return {
    ...target.macros,
    ...(SIMD_ON ? SIMD_DEFINES[target.arch] || {} : {}),
  };
}

/**
 * Minimal stand-ins for a few standard headers, used when the workspace does
 * not provide the real one. They are written in the subset the C++ front end
 * already understands, so programs that only need basic `std::string` and
 * `std::vector` behaviour compile without an external C++ standard library.
 */
const BUILTIN_HEADERS = {
  'msr/surface.h': SURFACE_BUILTIN,
  'msr/surface_wayland.h': WAYLAND_IMPL,
  'stdarg.h': `
typedef struct __msr_va_list {
  void *reg_save;
  long reg_index;
  void *overflow;
} va_list;
typedef va_list __gnuc_va_list;
#define va_start(ap, last) __msr_va_start(ap, last)
#define va_arg(ap, type) __msr_va_arg(ap, #type)
#define va_end(ap) __msr_va_end(ap)
#define va_copy(dst, src) __msr_va_copy(dst, src)
`,
  string: `
namespace std {
class string {
  char* p;
  long long n;
public:
  string() { p = 0; n = 0; }
  string(const char* s) { p = s; n = 0; while (s[n]) n = n + 1; }
  long long size() { return n; }
  long long length() { return n; }
  bool empty() { return n == 0; }
  const char* c_str() { return p; }
  char* data() { return p; }
  char operator[](long long i) { return p[i]; }
  char at(long long i) { return p[i]; }
  void clear() { n = 0; if (p) p[0] = 0; }
  bool operator==(const string& o) const {
    if (n != o.n) return false;
    for (long long i = 0; i < n; i = i + 1) {
      if (p[i] != o.p[i]) return false;
    }
    return true;
  }
  bool operator!=(const string& o) const { return !(*this == o); }
  bool operator<(const string& o) const {
    for (long long i = 0; i < n && i < o.n; i = i + 1) {
      if (p[i] < o.p[i]) return true;
      if (p[i] > o.p[i]) return false;
    }
    return n < o.n;
  }
  bool operator>(const string& o) const { return o < *this; }
  bool operator<=(const string& o) const { return !(*this > o); }
  bool operator>=(const string& o) const { return !(*this < o); }
  int compare(const string& o) const {
    long long m = n < o.n ? n : o.n;
    for (long long i = 0; i < m; i = i + 1) {
      if (p[i] < o.p[i]) return -1;
      if (p[i] > o.p[i]) return 1;
    }
    if (n < o.n) return -1;
    if (n > o.n) return 1;
    return 0;
  }
  string operator+(const string& o) const {
    char* q = new char[n + o.n + 1];
    for (long long i = 0; i < n; i = i + 1) q[i] = p[i];
    for (long long i = 0; i < o.n; i = i + 1) q[n + i] = o.p[i];
    q[n + o.n] = 0;
    string r(q);
    return r;
  }
  string& operator+=(const string& o) {
    char* q = new char[n + o.n + 1];
    for (long long i = 0; i < n; i = i + 1) q[i] = p[i];
    for (long long i = 0; i < o.n; i = i + 1) q[n + i] = o.p[i];
    q[n + o.n] = 0;
    p = q;
    n = n + o.n;
    return *this;
  }
  string& operator+=(const char* s) {
    string t(s);
    return *this += t;
  }
  void append(const string& o) { *this += o; }
  void append(const char* s) { *this += s; }
  long long find(char c) const {
    for (long long i = 0; i < n; i = i + 1) {
      if (p[i] == c) return i;
    }
    return -1;
  }
  long long find(const char* s) const {
    long long m = 0;
    while (s[m]) m = m + 1;
    if (m == 0) return 0;
    for (long long i = 0; i + m <= n; i = i + 1) {
      long long j = 0;
      while (j < m && p[i + j] == s[j]) j = j + 1;
      if (j == m) return i;
    }
    return -1;
  }
  string substr(long long pos, long long len) const {
    if (pos < 0) pos = 0;
    if (pos > n) pos = n;
    if (len < 0 || pos + len > n) len = n - pos;
    char* q = new char[len + 1];
    for (long long i = 0; i < len; i = i + 1) q[i] = p[pos + i];
    q[len] = 0;
    string r(q);
    return r;
  }
  string substr(long long pos) const {
    return substr(pos, n - pos);
  }
};
string to_string(long long v) {
  char* b = new char[32];
  long long i = 0;
  bool neg = false;
  if (v < 0) { neg = true; v = -v; }
  if (v == 0) { b[i] = 48; i = i + 1; }
  while (v > 0) {
    b[i] = 48 + (char)(v % 10);
    i = i + 1;
    v = v / 10;
  }
  if (neg) { b[i] = 45; i = i + 1; }
  for (long long j = 0; j < i / 2; j = j + 1) {
    char t = b[j];
    b[j] = b[i - 1 - j];
    b[i - 1 - j] = t;
  }
  b[i] = 0;
  string r(b);
  return r;
}
long long stol(const string& s) {
  const char* c = s.c_str();
  long long i = 0;
  while (c[i] == 32 || c[i] == 9 || c[i] == 10) i = i + 1;
  long long sign = 1;
  if (c[i] == 45) { sign = -1; i = i + 1; }
  else if (c[i] == 43) { i = i + 1; }
  long long v = 0;
  while (c[i] >= 48 && c[i] <= 57) {
    v = v * 10 + (c[i] - 48);
    i = i + 1;
  }
  return v * sign;
}
int stoi(const string& s) { return (int)stol(s); }
}
`,
  vector: `
namespace std {
template <class T>
struct vector {
  T* data;
  long long n;
  long long cap;
  vector() { data = 0; n = 0; cap = 0; }
  long long size() { return n; }
  bool empty() { return n == 0; }
  long long capacity() { return cap; }
  void push_back(T v) {
    if (n == cap) {
      long long nc = cap ? cap * 2 : 4;
      T* nd = new T[nc];
      for (long long i = 0; i < n; i++) nd[i] = data[i];
      data = nd;
      cap = nc;
    }
    data[n] = v;
    n = n + 1;
  }
  T& operator[](long long i) { return data[i]; }
  void clear() { n = 0; }
  T& back() { return data[n - 1]; }
  T& front() { return data[0]; }
  void pop_back() { n = n - 1; }
  T* begin() { return data; }
  T* end() { return data + n; }
  long long ptr_index(T* pos) {
    for (long long i = 0; i < n; i = i + 1) {
      if (data + i == pos) return i;
    }
    return n;
  }
  T* erase(T* pos) {
    long long i = ptr_index(pos);
    for (long long j = i; j + 1 < n; j = j + 1) data[j] = data[j + 1];
    if (i < n) n = n - 1;
    return data + i;
  }
  T* erase(T* first, T* last) {
    long long i = ptr_index(first);
    long long k = ptr_index(last);
    if (k < i) k = i;
    long long count = k - i;
    for (long long j = i; j + count < n; j = j + 1) data[j] = data[j + count];
    n = n - count;
    return data + i;
  }
  T* insert(T* pos, T v) {
    long long i = ptr_index(pos);
    push_back(v);
    for (long long j = n - 1; j > i; j = j - 1) data[j] = data[j - 1];
    data[i] = v;
    return data + i;
  }
  void reserve(long long c) {
    if (c <= cap) return;
    T* nd = new T[c];
    for (long long i = 0; i < n; i++) nd[i] = data[i];
    data = nd;
    cap = c;
  }
  void resize(long long m) {
    if (m > cap) reserve(m);
    n = m;
  }
  T& emplace_back() { T t; push_back(t); return back(); }
  T& emplace_back(T v) { push_back(v); return back(); }
  template <class A1, class A2>
  T& emplace_back(A1 a1, A2 a2) { T t(a1, a2); push_back(t); return back(); }
  template <class A1, class A2, class A3>
  T& emplace_back(A1 a1, A2 a2, A3 a3) {
    T t(a1, a2, a3);
    push_back(t);
    return back();
  }
  template <class A1, class A2, class A3, class A4>
  T& emplace_back(A1 a1, A2 a2, A3 a3, A4 a4) {
    T t(a1, a2, a3, a4);
    push_back(t);
    return back();
  }
  template <class A1, class A2, class A3, class A4, class A5>
  T& emplace_back(A1 a1, A2 a2, A3 a3, A4 a4, A5 a5) {
    T t(a1, a2, a3, a4, a5);
    push_back(t);
    return back();
  }
};
}
`,
  utility: `
namespace std {
template <class T>
void swap(T& a, T& b) {
  T t = a;
  a = b;
  b = t;
}
}
`,
  filesystem: `
namespace std {
namespace filesystem {
class path {
 public:
  static constexpr char preferred_separator = '/';
};
}
}
`,
  memory: `
namespace std {
template <class T, class D = int>
struct unique_ptr {
  T* p;
  unique_ptr() { p = 0; }
  unique_ptr(T* q) { p = q; }
  T* get() const { return p; }
  T* release() { T* q = p; p = 0; return q; }
  void reset() { p = 0; }
  void reset(T* q) { p = q; }
  void swap(unique_ptr& o) { T* q = p; p = o.p; o.p = q; }
  explicit operator bool() const { return p != 0; }
  T& operator*() const { return *p; }
  T* operator->() const { return p; }
  T& operator[](long long i) const { return p[i]; }
};
}
`,
  map: `
namespace std {
template <class K, class V>
struct map {
  K* keys;
  V* vals;
  long long n;
  long long cap;
  map() { keys = 0; vals = 0; n = 0; cap = 0; }
  long long size() { return n; }
  bool empty() { return n == 0; }
  void clear() { n = 0; }
  void reserve(long long c) {
    if (c <= cap) return;
    K* nk = new K[c];
    V* nv = new V[c];
    for (long long i = 0; i < n; i = i + 1) { nk[i] = keys[i]; nv[i] = vals[i]; }
    keys = nk;
    vals = nv;
    cap = c;
  }
  long long index_of(K k) {
    for (long long i = 0; i < n; i = i + 1) {
      if (keys[i] == k) return i;
    }
    return -1;
  }
  V& operator[](K k) {
    long long i = index_of(k);
    if (i < 0) {
      if (n == cap) reserve(cap ? cap * 2 : 4);
      i = n;
      keys[i] = k;
      n = n + 1;
    }
    return vals[i];
  }
  long long count(K k) { return index_of(k) < 0 ? 0 : 1; }
  V& at(K k) { return vals[index_of(k)]; }
  void erase(K k) {
    long long i = index_of(k);
    if (i < 0) return;
    for (long long j = i; j + 1 < n; j = j + 1) {
      keys[j] = keys[j + 1];
      vals[j] = vals[j + 1];
    }
    n = n - 1;
  }
};
}
`,
  algorithm: `
namespace std {
template <class T>
T min(T a, T b) { return a < b ? a : b; }
template <class T>
T max(T a, T b) { return a > b ? a : b; }
}
`,
  functional: `
namespace std {
template <class T>
struct less {
  bool operator()(const T& a, const T& b) const { return a < b; }
};
template <class T>
struct greater {
  bool operator()(const T& a, const T& b) const { return b < a; }
};
template <class T>
struct less_equal {
  bool operator()(const T& a, const T& b) const { return a <= b; }
};
template <class T>
struct greater_equal {
  bool operator()(const T& a, const T& b) const { return b <= a; }
};
template <class T>
struct equal_to {
  bool operator()(const T& a, const T& b) const { return a == b; }
};
template <class T>
struct not_equal_to {
  bool operator()(const T& a, const T& b) const { return a != b; }
};
}
`,
  iostream: `
namespace std {
struct ostream { int dummy; };
extern ostream cout;
extern ostream cerr;
extern ostream clog;
struct endl_t { int dummy; };
extern endl_t endl;
}
`,
  optional: `
namespace std {
struct nullopt_t { int dummy; };
constexpr nullopt_t nullopt = { 0 };
template <class T>
struct optional {
  T* p;
  optional() { p = 0; }
  optional(nullopt_t) { p = 0; }
  optional(T v) { p = new T(v); }
  optional(const optional& o) { if (o.p) p = new T(*o.p); else p = 0; }
  optional& operator=(const optional& o) {
    if (o.p) p = new T(*o.p); else p = 0;
    return *this;
  }
  optional& operator=(T v) { p = new T(v); return *this; }
  optional& operator=(nullopt_t) { p = 0; return *this; }
  bool has_value() const { return p != 0; }
  explicit operator bool() const { return p != 0; }
  T& value() { return *p; }
  const T& value() const { return *p; }
  T& operator*() { return *p; }
  const T& operator*() const { return *p; }
  T* operator->() { return p; }
  const T* operator->() const { return p; }
  T value_or(T d) { return p ? *p : d; }
  void reset() { p = 0; }
  T& emplace() { p = new T(); return *p; }
};
}
`,
  // --- C/POSIX headers used by freestanding C dependencies -----------------
  // Only the parts the compiler's own lowering understands: constants become
  // plain macros, prototypes describe libc-shaped calls that the MIR maps onto
  // its runtime surface.
  'stdio.h': `
#ifndef _MSR_STDIO_H
#define _MSR_STDIO_H
typedef struct _msr_FILE FILE;
#define EOF (-1)
#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
int printf(const char*, ...);
int fprintf(FILE*, const char*, ...);
int sprintf(char*, const char*, ...);
int snprintf(char*, unsigned long, const char*, ...);
int vsnprintf(char*, unsigned long, const char*, void*);
int puts(const char*);
int putchar(int);
FILE* fopen(const char*, const char*);
FILE* fdopen(int, const char*);
int fclose(FILE*);
unsigned long fread(void*, unsigned long, unsigned long, FILE*);
unsigned long fwrite(const void*, unsigned long, unsigned long, FILE*);
int fseek(FILE*, long, int);
long ftell(FILE*);
int fflush(FILE*);
void perror(const char*);
#endif
`,
  'fcntl.h': `
#ifndef _MSR_FCNTL_H
#define _MSR_FCNTL_H
#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 0100
#define O_EXCL 0200
#define O_TRUNC 01000
#define O_APPEND 02000
#define O_NONBLOCK 04000
#define O_CLOEXEC 02000000
#define O_LARGEFILE 0
#define O_BINARY 0
#define F_GETFD 1
#define F_SETFD 2
#define F_GETFL 3
#define F_SETFL 4
int open(const char*, int, ...);
int fcntl(int, int, ...);
#endif
`,
  'unistd.h': `
#ifndef _MSR_UNISTD_H
#define _MSR_UNISTD_H
#ifndef SEEK_SET
#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
#endif
long read(int, void*, unsigned long);
long write(int, const void*, unsigned long);
int close(int);
long lseek(int, long, int);
int unlink(const char*);
int access(const char*, int);
#endif
`,
  'time.h': `
#ifndef _MSR_TIME_H
#define _MSR_TIME_H
typedef long time_t;
typedef long clock_t;
struct timespec { time_t tv_sec; long tv_nsec; };
struct tm {
  int tm_sec;
  int tm_min;
  int tm_hour;
  int tm_mday;
  int tm_mon;
  int tm_year;
  int tm_wday;
  int tm_yday;
  int tm_isdst;
  long tm_gmtoff;
  const char* tm_zone;
};
clock_t clock(void);
time_t time(time_t*);
double difftime(time_t, time_t);
struct tm* localtime(const time_t*);
struct tm* gmtime(const time_t*);
unsigned long strftime(char*, unsigned long, const char*, const struct tm*);
int nanosleep(const struct timespec*, struct timespec*);
#endif
`,
  'sys/time.h': `
#ifndef _MSR_SYS_TIME_H
#define _MSR_SYS_TIME_H
#ifndef _MSR_TIME_T_DEFINED
#define _MSR_TIME_T_DEFINED
typedef long time_t;
#endif
struct timeval { time_t tv_sec; long tv_usec; };
int gettimeofday(struct timeval*, void*);
#endif
`,
  'errno.h': `
#ifndef _MSR_ERRNO_H
#define _MSR_ERRNO_H
extern int errno;
#define ENOENT 2
#define EPERM 1
#define EIO 5
#define EINTR 4
#define EAGAIN 11
#define EWOULDBLOCK EAGAIN
#define ENOMEM 12
#define EACCES 13
#define EEXIST 17
#define ENODEV 19
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define ENOSPC 28
#define EPIPE 32
#define ERANGE 34
#define ENOSYS 38
#define ENOTEMPTY 39
#endif
`,
};


/**
 * Candidate repository roots for a source file. Skia-style includes are
 * written relative to the checkout root (`include/core/SkRect.h`), so every
 * ancestor is considered; a candidate only matters if the include actually
 * resolves under it.
 * @param {string} file @returns {string[]}
 */
function rootsFor(file) {
  /** @type {string[]} */
  const roots = [];
  let dir = dirname(resolve(file));
  for (let i = 0; i < 12; i++) {
    roots.push(dir);
    // also add common kernel include subdirs relative to tree root guesses
    roots.push(resolve(dir, 'include'));
    roots.push(resolve(dir, 'include/uapi'));
    roots.push(resolve(dir, 'arch/arm64/include'));
    roots.push(resolve(dir, 'arch/arm64/include/uapi'));
    roots.push(resolve(dir, 'arch/arm64/include/generated'));
    roots.push(resolve(dir, 'include/generated'));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

/**
 * Resolve one include specifier from a file, using only the in-memory
 * workspace. Exact candidate paths are tried first; a flat basename lookup is
 * the final fallback (Skia uses `#include "SkRect.h"` in places).
 * @param {string} spec @param {string} fromFile @param {boolean} angled
 * @param {string[]} roots @param {{files: Map<string,string>, basenames: Map<string,string>}} ws
 * @returns {string|null}
 */
// C standard headers must not be resolved by basename against the workspace.
// A tree such as V8 contains `src/objects/string.h`; treating `<string.h>` as
// that file pulls the whole object model into unrelated headers and changes
// macro/include ordering.
const STANDARD_C_HEADERS = new Set([
  'assert.h', 'complex.h', 'ctype.h', 'errno.h', 'fenv.h', 'float.h',
  'inttypes.h', 'iso646.h', 'limits.h', 'locale.h', 'math.h', 'setjmp.h',
  'signal.h', 'stdalign.h', 'stdarg.h', 'stdatomic.h', 'stdbool.h',
  'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'stdnoreturn.h',
  'string.h', 'tgmath.h', 'threads.h', 'time.h', 'uchar.h', 'wchar.h',
  'wctype.h',
  // POSIX headers commonly included by C dependencies (libuv, zlib).
  'fcntl.h', 'unistd.h', 'sys/stat.h', 'sys/types.h', 'sys/time.h',
  'sys/auxv.h', 'pthread.h', 'dirent.h', 'poll.h', 'netinet/in.h',
  'netinet/tcp.h', 'sys/socket.h', 'sys/un.h', 'arpa/inet.h', 'netdb.h',
]);

function resolveInclude(spec, fromFile, angled, roots, ws) {
  /** @type {string[]} */
  const dirs = [];
  if (!angled) dirs.push(dirname(fromFile));
  for (const root of roots) {
    dirs.push(root);
    dirs.push(resolve(root, 'include'));
    dirs.push(resolve(root, 'src'));
    dirs.push(resolve(root, 'include/uapi'));
    dirs.push(resolve(root, 'arch/arm64/include'));
    dirs.push(resolve(root, 'arch/arm64/include/uapi'));
    dirs.push(resolve(root, 'arch/arm64/include/generated'));
    dirs.push(resolve(root, 'include/generated'));
    dirs.push(resolve(root, 'uapi'));
  }
  // try exact paths first
  for (const dir of dirs) {
    const hit = resolve(dir, spec);
    if (ws.files.has(hit)) return hit;
  }
  // try with arch/arm64/include prefix
  for (const dir of dirs) {
    const hit2 = resolve(dir, 'arch/arm64/' + spec);
    if (ws.files.has(hit2)) return hit2;
  }
  const base = basename(spec);
  if (angled && STANDARD_C_HEADERS.has(base)) return null;
  return ws.basenames.get(base) || null;
}

/**
 * Parse a C integer/float literal. Returns NaN when the text is not numeric.
 * @param {string} raw
 */
function parseNumber(raw) {
  const s = raw.replace(/[uUlL]+$/, '');
  if (/^0[xX][0-9a-fA-F]+$/.test(s)) return parseInt(s, 16);
  if (/^0[0-7]+$/.test(s)) return parseInt(s, 8);
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (/^\d*\.\d+(?:[eE][-+]?\d+)?[fF]?$/.test(s) || /^\d+[eE][-+]?\d+[fF]?$/.test(s)) {
    return parseFloat(s.replace(/[fF]$/, ''));
  }
  return NaN;
}

/** @param {string} expr */
function tokenizeCond(expr) {
  const toks = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[0-9a-fA-FxX.]/.test(expr[j])) j++;
      while (j < expr.length && /[uUlL]/.test(expr[j])) j++;
      toks.push({ kind: 'num', value: parseNumber(expr.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      toks.push({ kind: 'ident', value: expr.slice(i, j) });
      i = j;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (CONDITION_TWO_CHAR_OPS.has(two)) {
      toks.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (CONDITION_ONE_CHAR_OPS.has(ch)) {
      toks.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    // Unknown character: skip it (permissive).
    i++;
  }
  return toks;
}

/**
 * Evaluate a `#if` expression. Unknown identifiers evaluate to 0.
 * @param {string} expr @param {Map<string,string>} defines
 */
function evalCondition(expr, defines, macroDefs) {
  let replaced = expr.replace(
    /defined\s*\(\s*([A-Za-z_]\w*)\s*\)|defined\s+([A-Za-z_]\w*)/g,
    (_m, a, b) => (defines.has(a || b) ? '1' : '0'),
  );
  if (macroDefs) {
    replaced = expandMacros(replaced, macroDefs, { line: 0, expand: true });
  }
  const toks = tokenizeCond(replaced);
  let pos = 0;

  const peek = () => toks[pos];
  const eat = (v) => {
    const t = toks[pos];
    if (t && t.value === v) { pos++; return true; }
    return false;
  };
  const valueOfIdent = (v) => {
    const raw = defines.get(v);
    if (raw === undefined || raw === '') return 0;
    const n = parseNumber(raw.trim());
    return Number.isNaN(n) ? 0 : n;
  };

  /** @param {number} minPrec @returns {number} */
  const parseExpr = (minPrec) => {
    let left = parseUnary();
    for (;;) {
      const t = peek();
      if (!t || t.kind !== 'op') break;
      const prec = BIN_PREC[t.value];
      if (prec === undefined || prec < minPrec) break;
      pos++;
      const right = parseExpr(prec + 1);
      left = applyBin(t.value, left, right);
    }
    // Ternary is right-associative and lowest precedence.
    if (minPrec === 0 && eat('?')) {
      const a = parseExpr(0);
      eat(':');
      const b = parseExpr(0);
      left = left ? a : b;
    }
    return left;
  };

  const parseUnary = () => {
    if (eat('!')) return parseUnary() ? 0 : 1;
    if (eat('~')) return ~parseUnary();
    if (eat('-')) return -parseUnary();
    if (eat('+')) return parseUnary();
    if (eat('(')) {
      const v = parseExpr(0);
      eat(')');
      return v;
    }
    const t = peek();
    if (!t) return 0;
    pos++;
    if (t.kind === 'num') return Number.isNaN(t.value) ? 0 : t.value;
    if (t.kind === 'ident') return valueOfIdent(t.value);
    return 0;
  };

  return parseExpr(0) !== 0;
}

const BIN_PREC = {
  '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5,
  '==': 6, '!=': 6, '<': 7, '<=': 7, '>': 7, '>=': 7,
  '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10,
};

function applyBin(op, a, b) {
  switch (op) {
    case '||': return a || b ? 1 : 0;
    case '&&': return a && b ? 1 : 0;
    case '|': return a | b;
    case '^': return a ^ b;
    case '&': return a & b;
    case '==': return a === b ? 1 : 0;
    case '!=': return a !== b ? 1 : 0;
    case '<': return a < b ? 1 : 0;
    case '<=': return a <= b ? 1 : 0;
    case '>': return a > b ? 1 : 0;
    case '>=': return a >= b ? 1 : 0;
    case '<<': return a << b;
    case '>>': return a >> b;
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b === 0 ? 0 : Math.trunc(a / b);
    case '%': return b === 0 ? 0 : a % b;
    default: return 0;
  }
}

/**
 * True when a macro body can be substituted safely in code: literals and
 * arithmetic only (no casts, calls, or types).
 * @param {string} body
 */
function isNumericMacroBody(body) {
  const s = body.trim();
  if (!s) return false;
  // C++ boolean literals are valid arithmetic constants in preprocessor
  // conditions and ordinary constant expressions.
  if (s === 'true') return true;
  if (s === 'false') return true;
  if (!/^[-+~!()\d\s.a-fA-FxXuUlL]*$/.test(s)) return false;
  return /\d/.test(s);
}

/** Replace whole-word identifiers in `line` using `numeric` (skips literals). */
function substituteNumeric(line, numeric) {
  if (numeric.size === 0) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < line.length) {
        out += line[i];
        if (line[i] === '\\' && i + 1 < line.length) { out += line[i + 1]; i += 2; continue; }
        if (line[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < line.length && /[A-Za-z0-9_]/.test(line[j])) j++;
      const id = line.slice(i, j);
      out += numeric.has(id) ? numeric.get(id) : id;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Torque generates a `<type>-tq.inc` header for every bitfield struct. When
 * all of its fields are single bits it also emits an enum of flag masks under
 * the macro `DEFINE_TORQUE_GENERATED_<TYPE_NAME>()`, which owning C++ classes
 * invoke in their bodies (for example `DebugInfo` uses
 * `DEFINE_TORQUE_GENERATED_DEBUG_INFO_FLAGS()` and then refers to
 * `kDebugExecutionMode`). A plain V8 source checkout does not contain those
 * generated headers, so derive the flag masks directly from the `.tq` files:
 * field order determines bit offsets, exactly as Torque lays them out.
 *
 * @param {{files?: Map<string,string>}} ws
 * @returns {Map<string, {params: string[], variadic: boolean, body: string}>}
 */
function torqueFlagMacros(ws) {
  /** @type {Map<string, {params: string[], variadic: boolean, body: string}>} */
  const out = new Map();
  if (!ws || !ws.files) return out;
  const camel = (s) => s.replace(/[_-]+(.)?/g, (_m, c) => (c ? c.toUpperCase() : ''))
    .replace(/^(.)/, (_m, c) => c.toUpperCase());
  // `CapifyStringWithUnderscores` inserts a boundary before an upper-case
  // letter that follows a lower-case one, with a special case for a leading
  // `JS` prefix (`JSDurationFormatFlags` -> `JS_DURATION_FORMAT_FLAGS`).
  const capify = (s) => {
    let result = '';
    let previousLowerOrDigit = false;
    const js = s.indexOf('JS');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if ((previousLowerOrDigit && /[A-Z]/.test(ch)) || (js >= 0 && i === js + 2)) {
        result += '_';
      }
      if (ch === '.' || ch === '-') {
        result += '_';
        previousLowerOrDigit = false;
        continue;
      }
      result += ch.toUpperCase();
      previousLowerOrDigit = /[a-z0-9]/.test(ch);
    }
    return result;
  };
  for (const [path, text] of ws.files) {
    if (!path.endsWith('.tq') || !text.includes('bitfield struct')) continue;
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const structs = /bitfield\s+struct\s+([A-Za-z_]\w*)\s+extends\s+[A-Za-z_]\w*\s*\{([^}]*)\}/g;
    let m;
    while ((m = structs.exec(clean))) {
      const fields = [];
      let offset = 0;
      const fieldRe = /(?:^|\n)\s*([A-Za-z_]\w*)\s*:\s*[^:;\n]+:\s*(\d+)\s*bit\s*;/g;
      let fm;
      while ((fm = fieldRe.exec(m[2]))) {
        const bits = Number(fm[2]);
        if (!(bits >= 1)) continue;
        fields.push({ name: fm[1], bits, offset });
        offset += bits;
      }
      // Torque only emits the flag enum when every field is one bit wide.
      if (!fields.length || fields.some((f) => f.bits !== 1)) continue;
      const body = fields
        .map((f) => `static constexpr int k${camel(f.name)} = ${1 << f.offset};`)
        .join(' ');
      out.set(`DEFINE_TORQUE_GENERATED_${capify(m[1])}`, {
        params: [], variadic: false, body,
      });
    }
  }
  return out;
}

/**
 * Preprocess a set of C/C++ translation units against an in-memory workspace.
 *
 * All translation units share one `seen` set: headers are preprocessed at most
 * once per build (a unity-style pass), so preprocessing scales with the size of
 * the workspace rather than TUs × headers.
 *
 * @param {string[]} paths
 * @param {{includeDirs?: string[], defines?: Record<string, string|number>,
 *          target?: string,
 *          sources?: Map<string,string>|{name:string,text:string}[],
 *          workspace?: {root: string, files: Map<string,string>, basenames: Map<string,string>}}} [opts]
 * @returns {{
 *   files: {path: string, text: string}[],
 *   macros: string[],
 *   skipped: number,
 *   resolved: number,
 *   branchesDropped: number,
 * }}
 */
export function preprocessCppIncludes(paths, opts = {}) {
  const ws = opts.workspace || (opts.sources
    ? memoryWorkspace(opts.sources)
    : (() => {
        const selected = chooseWorkspace(paths);
        return loadWorkspace(selected.root, { recursive: selected.recursive, extraPaths: paths });
      })());
  const defines = new Map(Object.entries({ ...DEFAULT_DEFINES, ...targetDefines(opts.target) }));
  for (const [k, v] of Object.entries(opts.defines || {})) defines.set(k, String(v));
  /** @type {Map<string, {params: string[]|null, variadic: boolean, body: string}>} */
  const macroDefs = new Map();
  for (const [k, v] of defines) {
    macroDefs.set(k, { params: null, variadic: false, body: v });
  }
  // A plain V8 source checkout omits build-time generated headers
  // (`builtins-generated/bytecodes-builtins-list.h`,
  // `torque-generated/builtin-definitions.h`). Their macro lists are still
  // referenced by `BUILTIN_LIST`, so provide empty fallbacks: dependent
  // expansions then stay syntactically valid instead of leaving an unexpanded
  // macro name inside an enum. A real generated header overrides these.
  for (const [k, params] of Object.entries({
    BUILTIN_LIST_FROM_TORQUE: ['CPP', 'TFJ', 'TFC', 'TFS', 'TFH', 'ASM'],
    BUILTIN_LIST_BYTECODE_HANDLERS: ['V'],
  })) {
    macroDefs.set(k, { params, variadic: false, body: '' });
  }
  // Bitfield flag enums normally live in Torque-generated headers. Derive them
  // from the `.tq` sources when those headers are absent, so constants such as
  // `kDebugExecutionMode` fold instead of failing enum resolution.
  for (const [k, def] of torqueFlagMacros(ws)) macroDefs.set(k, def);
  // Macros this front end deliberately overrides, even when a source file
  // redefines them.
  /** @type {Set<string>} */
  const lockedMacros = new Set(['USE']);
  // `USE(x)` only silences unused-variable warnings. V8 defines it as a
  // temporary `Use[]` array, which the front end cannot lay out; an empty
  // variadic macro has the same runtime meaning and accepts any arity.
  macroDefs.set('USE', { params: [], variadic: true, body: '' });
  defines.set('USE', '');
  /** @type {{n: number}} */
  const counter = { n: 0 };
  /** @type {Map<string,string>} */
  const numeric = new Map();
  /** @type {Set<string>} */
  const macros = new Set();
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Set<string>} */
  const reentrant = new Set();
  /** @type {{path: string, text: string}[]} */
  const files = [];
  const extraRoots = (opts.includeDirs || []).map((d) => resolve(d));
  let skipped = 0;
  let resolved = 0;
  let branchesDropped = 0;

  /** @param {string} file */
  const visit = (file) => {
    const abs = resolve(file);
    // Some V8 headers (`object-macros.h`) deliberately omit include guards and
    // are paired with an `*-undef.h` that clears their macros; later files
    // re-include them to restore those definitions. Guarded files, once
    // processed, cannot contribute anything on a second pass (their guard is
    // still defined), so only guardless files are reprocessed — and only their
    // macro state, never their emitted text.
    if (reentrant.has(abs)) return;
    const raw = ws.files.get(abs);
    if (raw === undefined) {
      if (!seen.has(abs)) { seen.add(abs); skipped++; }
      return;
    }
    const already = seen.has(abs);
    if (already && isIncludeGuarded(raw)) {
      return;
    }
    if (!already) seen.add(abs);
    const roots = [...extraRoots, ...rootsFor(abs)];
    reentrant.add(abs);
    // A guardless file included again only refreshes macro state; it emits no
    // new text, so its include edges and dropped branches are not new ones.
    const countBefore = { resolved, skipped, branchesDropped };
    const text = preprocessText(raw, abs, roots, ws);
    reentrant.delete(abs);
    if (already) {
      resolved = countBefore.resolved;
      skipped = countBefore.skipped;
      branchesDropped = countBefore.branchesDropped;
    }
    // Dependency-first: headers have already been pushed by the recursive
    // include handling above.
    if (!already) files.push({ path: abs, text });
  };

  /**
   * @param {string} raw @param {string} abs @param {string[]} roots
   * @param {{files: Map<string,string>, basenames: Map<string,string>}} ws
   * @returns {string}
   */
  const preprocessText = (raw, abs, roots, ws, inline = false) => {
    const lines = raw.split('\n');
    /** @type {string[]} */
    const out = [];
    /** @type {{parentActive: boolean, active: boolean, taken: boolean}[]} */
    const stack = [];
    /** @type {{blockComment: boolean}} */
    const commentState = { blockComment: false };
    // Bracket depth of the code emitted so far. An include that appears inside
    // an initializer (`static const char* x[] = { #include "data.h" };`) must be
    // inlined, not split into a separate translation unit.
    let depth = 0;
    const isActive = () => (stack.length === 0 ? true : stack[stack.length - 1].active);

    for (let i = 0; i < lines.length; i++) {
      let logical = lines[i];
      // Join backslash continuations (directives and long macros).
      while (logical.trimEnd().endsWith('\\') && i + 1 < lines.length) {
        logical = logical.slice(0, logical.lastIndexOf('\\')) + ' ' + lines[++i];
        out.push('');
      }
      // Join lines of a function-like macro invocation that spans them
      // (`BUILTIN_LIST(...)` is commonly split across two lines).
      if (!/^\s*#/.test(logical)) {
        while (hasOpenMacroCall(logical, macroDefs) && i + 1 < lines.length) {
          logical += ' ' + lines[++i];
          out.push('');
        }
      }
      const m = /^\s*#\s*([A-Za-z_]\w*)(.*)$/.exec(logical);
      if (!m) {
        const active = isActive();
        const expandedLine = expandMacros(logical, macroDefs, {
          line: i + 1,
          file: abs,
          counter,
          commentState,
          expand: active,
        });
        if (active) depth = Math.max(0, depth + bracketDepthDelta(expandedLine));
        out.push(active ? expandedLine : '');
        continue;
      }
      const name = m[1];
      const rest = m[2] || '';
      if (name === 'if' || name === 'ifdef' || name === 'ifndef') {
        const parentActive = isActive();
        let cond = false;
        if (parentActive) {
          if (name === 'if') cond = evalCondition(rest, defines, macroDefs);
          else {
            const macro = (rest.trim().split(/\s+/)[0] || '');
            cond = name === 'ifdef' ? defines.has(macro) : !defines.has(macro);
          }
        }
        if (!cond && parentActive) branchesDropped++;
        stack.push({ parentActive, active: parentActive && cond, taken: parentActive && cond });
        out.push('');
        continue;
      }
      if (name === 'elif') {
        const frame = stack[stack.length - 1];
        if (frame) {
          const cond = !frame.taken && frame.parentActive && evalCondition(rest, defines, macroDefs);
          if (frame.parentActive && !cond) branchesDropped++;
          frame.active = cond;
          frame.taken = frame.taken || cond;
        }
        out.push('');
        continue;
      }
      if (name === 'else') {
        const frame = stack[stack.length - 1];
        if (frame) {
          frame.active = !frame.taken && frame.parentActive;
          if (frame.parentActive && !frame.active) branchesDropped++;
          frame.taken = true;
        }
        out.push('');
        continue;
      }
      if (name === 'endif') {
        stack.pop();
        out.push('');
        continue;
      }
      if (!isActive()) { out.push(''); continue; }
      if (name === 'include') {
        const inc = /^\s*[<"]([^>"]+)[>"]/.exec(rest);
        if (inc && inc[1]) {
          const angled = rest.includes('<') || inc[0].includes('<');
          const spec = inc[1].trim();
          const hit = resolveInclude(spec, abs, angled, roots, ws);
          if (hit && (inline || depth > 0)) {
            // Inside an initializer/expression: keep the included text in
            // place so the enclosing declaration sees it. The inline path does
            // not go through `visit`, so it must enforce the same reentrancy
            // guard itself or a cyclic header recurses forever.
            const raw2 = ws.files.get(hit);
            if (raw2 !== undefined && !reentrant.has(hit)) {
              resolved++;
              const subRoots = [...extraRoots, ...rootsFor(hit)];
              reentrant.add(hit);
              const incText = preprocessText(raw2, hit, subRoots, ws, true);
              reentrant.delete(hit);
              out.push(...incText.split('\n'));
            } else if (raw2 === undefined) {
              skipped++;
            }
          } else if (hit) { resolved++; visit(hit); }
          else if (BUILTIN_HEADERS[spec]) {
            // No workspace copy: fall back to the built-in subset header.
            // Give it a virtual absolute path and run it through `visit` so
            // its #define/#if state is applied and nested built-in includes
            // resolve like ordinary headers.
            const key = '/__msr__/builtin/' + spec;
            const had = ws.files.has(key);
            if (!had) ws.files.set(key, BUILTIN_HEADERS[spec]);
            resolved++;
            visit(key);
            if (!had) ws.files.delete(key);
          } else { skipped++; }
        }
        out.push('');
        continue;
      }
      if (name === 'include_next') {
        const inc = /^\s*[<"]([^>"]+)[>"]/.exec(rest);
        if (inc && inc[1]) {
          const angled = rest.includes('<') || inc[0].includes('<');
          const hit = resolveInclude(inc[1].trim(), abs, angled, roots, ws);
          if (hit) { resolved++; visit(hit); } else { skipped++; }
        }
        out.push('');
        continue;
      }
      if (name === 'define') {
        const dm = /^\s+([A-Za-z_]\w*)(.*)$/.exec(rest);
        if (dm && !lockedMacros.has(dm[1])) {
          const macro = dm[1];
          const body = dm[2];
          macros.add(macro);
          if (body.startsWith('(')) {
            // Function-like macro: now expanded at use sites.
            const def = parseFunctionMacro(body);
            if (def) macroDefs.set(macro, def);
            else macroDefs.set(macro, { params: [], variadic: false, body: '' });
            defines.set(macro, '');
            numeric.delete(macro);
          } else {
            const value = body.trim();
            defines.set(macro, value);
            macroDefs.set(macro, { params: null, variadic: false, body: value });
            const expanded = substituteNumeric(value, numeric);
            if (expanded === 'true') numeric.set(macro, '1');
            else if (expanded === 'false') numeric.set(macro, '0');
            else if (isNumericMacroBody(expanded)) numeric.set(macro, expanded);
            else numeric.delete(macro);
          }
        }
        out.push('');
        continue;
      }
      if (name === 'undef') {
        const macro = rest.trim().split(/\s+/)[0] || '';
        if (macro) { defines.delete(macro); macroDefs.delete(macro); numeric.delete(macro); }
        out.push('');
        continue;
      }
      // #pragma / #error / line markers and anything else: keep the line
      // count stable, let the parser ignore the directive.
      out.push('');
    }
    return out.join('\n');
  };

  for (const p of paths) visit(p);
  return { files, macros: [...macros], skipped, resolved, branchesDropped };
}
/**
 * Backwards-compatible helper: return just the resolved file paths in
 * dependency order.
 * @param {string[]} paths
 * @param {{includeDirs?: string[]}} [opts]
 * @returns {{files: string[], skipped: number, resolved: number, macros: string[]}}
 */
export function expandCppIncludes(paths, opts = {}) {
  const r = preprocessCppIncludes(paths, opts);
  return {
    files: r.files.map((f) => f.path),
    skipped: r.skipped,
    resolved: r.resolved,
    macros: r.macros,
  };
}

