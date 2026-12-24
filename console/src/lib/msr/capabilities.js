/**
 * Capability ledger: language features, the lowering paths that claim them and
 * a minimal executable probe for each.
 *
 * This is data, not build logic. The capabilities section of
 * `test/runtime.test.ms` compiles and runs every case, and
 * `tools/capabilities.mjs` renders the same table for the docs.
 * When a feature moves from AST-only to the shared MIR path, flip its `mir`
 * field here and the parity test starts covering it.
 *
 * `ast`/`mir`/`wasm` values:
 *   true            supported; the probe must compile and run
 *   false           known unsupported; the probe must fail loudly (never a stub)
 *   'n/a'           path does not apply to this case
 */

/** @typedef {{
 *   id: string,
 *   area: string,
 *   frontend: string,
 *   path: string,
 *   source: string,
 *   entry?: string,
 *   expect?: { stdout?: string, status?: number },
 *   ast: boolean|'n/a',
 *   mir: boolean|'n/a',
 *   wasm: boolean|'n/a',
 *   gap?: string,
 * }} FeatureCase
 */

/** @type {FeatureCase[]} */
export const FEATURES = Object.freeze([
  // ------------------------------------------------------------------- Java
  {
    id: 'java.arith',
    area: 'java',
    frontend: 'java',
    path: 'Arith.java',
    entry: 'Main.main',
    ast: true,
    mir: true,
    wasm: true,
    source: `public class Main {
  public static void main(String[] a) {
    int s = 0;
    for (int i = 1; i <= 5; i++) s += i;
    System.out.println(s);
  }
}`,
    expect: { stdout: '15\n', status: 0 },
  },
  {
    id: 'java.strings',
    area: 'java',
    frontend: 'java',
    path: 'Strings.java',
    entry: 'Main.main',
    ast: true,
    mir: true,
    wasm: false,
    gap: 'wasm runtime has no __intcat (Java string + int)',
    source: `public class Main {
  public static void main(String[] a) {
    String s = "ab";
    System.out.println(s + 3);
    System.out.println(s == "ab");
  }
}`,
    expect: { stdout: 'ab3\n1\n', status: 0 },
  },
  {
    id: 'java.arrays',
    area: 'java',
    frontend: 'java',
    path: 'Arrays.java',
    entry: 'Main.main',
    ast: true,
    mir: true,
    wasm: false,
    source: `public class Main {
  public static void main(String[] a) {
    int[] xs = new int[3];
    xs[0] = 4; xs[1] = 5; xs[2] = 6;
    int s = 0;
    for (int i = 0; i < 3; i++) s += xs[i];
    System.out.println(s);
  }
}`,
    expect: { stdout: '15\n', status: 0 },
  },

  // ----------------------------------------------------------------- Kotlin
  {
    id: 'kotlin.ranges',
    area: 'kotlin',
    frontend: 'kotlin',
    path: 'Ranges.kt',
    ast: true,
    mir: true,
    wasm: false,
    source: `fun sumTo(n: Int): Int {
  var s = 0
  for (i in 1..n) { s += i }
  return s
}
fun main() { println(sumTo(5)) }`,
    expect: { stdout: '15\n', status: 0 },
  },
  {
    id: 'kotlin.class',
    area: 'kotlin',
    frontend: 'kotlin',
    path: 'Class.kt',
    ast: true,
    mir: true,
    wasm: false,
    source: `class Box {
  fun twice(x: Int): Int { return x * 2 }
  fun main() { println(twice(21)) }
}`,
    expect: { stdout: '42\n', status: 0 },
  },

  // -------------------------------------------------------------------- C++
  {
    id: 'cpp.class',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Class.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `struct Box {
  int x;
  int y;
  int sum() { return x + y; }
};
int main() {
  Box b;
  b.x = 10; b.y = 20;
  println(b.sum());
  return 0;
}`,
    expect: { stdout: '30\n', status: 0 },
  },
  {
    id: 'cpp.virtual',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Virtual.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `struct Base { virtual int value() { return 1; } };
struct Derived : Base { int value() override { return 2; } };
int main() {
  Derived d;
  Base* p = &d;
  println(p->value());
  return 0;
}`,
    expect: { stdout: '2\n', status: 0 },
  },
  {
    id: 'cpp.template',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Template.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `template <class T> T twice(T x) { return x + x; }
int main() {
  println(twice(21));
  return 0;
}`,
    expect: { stdout: '42\n', status: 0 },
  },
  {
    id: 'cpp.lambda',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Lambda.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `int main() {
  int base = 10;
  auto add = [base](int x) { return base + x; };
  println(add(5));
  return 0;
}`,
    expect: { stdout: '15\n', status: 0 },
  },
  {
    id: 'cpp.reference',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Reference.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `int main() {
  int x = 5;
  int& r = x;
  r += 7;
  println(x);
  return 0;
}`,
    expect: { stdout: '12\n', status: 0 },
  },
  {
    id: 'cpp.operator',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Operator.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `struct V {
  int x;
  V operator+(const V& o) { V r; r.x = x + o.x; return r; }
};
int main() {
  V a; a.x = 4;
  V b; b.x = 5;
  println((a + b).x);
  return 0;
}`,
    expect: { stdout: '9\n', status: 0 },
  },
  {
    id: 'cpp.range-for',
    area: 'cpp',
    frontend: 'cpp',
    path: 'RangeFor.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `int main() {
  int a[4] = {1, 2, 3, 4};
  int s = 0;
  for (int v : a) s += v;
  println(s);
  return 0;
}`,
    expect: { stdout: '10\n', status: 0 },
  },
  {
    id: 'cpp.printf',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Printf.cpp',
    ast: true,
    mir: true,
    wasm: true,
    source: `int main() {
  printf("%d %s %c\\n", 42, "hi", 'A');
  return 0;
}`,
    expect: { stdout: '42 hi A\n', status: 0 },
  },
  {
    id: 'cpp.string',
    area: 'cpp',
    frontend: 'cpp',
    path: 'String.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `#include <string>
int main() {
  std::string a = "foo";
  std::string b = "bar";
  printf("%s %d\\n", (a + b).c_str(), (int)(a + b).size());
  return 0;
}`,
    expect: { stdout: 'foobar 6\n', status: 0 },
  },
  {
    id: 'cpp.vector',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Vector.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `#include <vector>
int main() {
  std::vector<int> v;
  v.push_back(4);
  v.push_back(9);
  printf("%d %d\\n", (int)v.size(), v[0] + v[1]);
  return 0;
}`,
    expect: { stdout: '2 13\n', status: 0 },
  },
  {
    id: 'cpp.sort',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Sort.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `#include <algorithm>
int main() {
  int a[3] = {3, 1, 2};
  std::sort(a, a + 3);
  printf("%d %d %d\\n", a[0], a[1], a[2]);
  return 0;
}`,
    expect: { stdout: '1 2 3\n', status: 0 },
  },
  {
    id: 'cpp.map-int',
    area: 'cpp',
    frontend: 'cpp',
    path: 'MapInt.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `#include <map>
int main() {
  std::map<int, int> m;
  m[1] = 7;
  m[2] = 8;
  printf("%d %d\\n", (int)m.size(), m[1] + m[2]);
  return 0;
}`,
    expect: { stdout: '2 15\n', status: 0 },
  },
  {
    id: 'cpp.map',
    area: 'cpp',
    frontend: 'cpp',
    path: 'Map.cpp',
    ast: true,
    mir: true,
    wasm: false,
    source: `#include <map>
#include <string>
int main() {
  std::map<std::string, int> m;
  m["a"] = 1;
  m["b"] = 2;
  m["a"] = 3;
  printf("%d %d %d\\n", (int)m.size(), m["a"], m["b"]);
  return 0;
}`,
    expect: { stdout: '2 3 2\n', status: 0 },
  },

  // ------------------------------------------------------------------- Rust
  {
    id: 'rust.arith',
    area: 'rust',
    frontend: 'rust',
    path: 'Arith.rs',
    ast: 'n/a',
    mir: true,
    wasm: true,
    source: `fn add(a: i32, b: i32) -> i32 { a + b }
fn main() {
  println!("{}", add(20, 22));
}`,
    expect: { stdout: '42\n', status: 0 },
  },
  {
    id: 'rust.loops',
    area: 'rust',
    frontend: 'rust',
    path: 'Loops.rs',
    ast: 'n/a',
    mir: true,
    wasm: true,
    source: `fn main() {
  let mut s = 0;
  for i in 0..10 {
    if i == 3 { continue; }
    if i == 7 { break; }
    s += i;
  }
  println!("{}", s);
}`,
    expect: { stdout: '18\n', status: 0 },
  },
  {
    id: 'rust.struct',
    area: 'rust',
    frontend: 'rust',
    path: 'Struct.rs',
    ast: 'n/a',
    mir: true,
    wasm: false,
    source: `struct Point { x: i32, y: i32 }
impl Point {
  fn sum(&self) -> i32 { self.x + self.y }
}
fn main() {
  let p: Point;
  p.x = 3;
  p.y = 4;
  println!("{}", p.sum());
}`,
    expect: { stdout: '7\n', status: 0 },
  },
  {
    id: 'rust.match',
    area: 'rust',
    frontend: 'rust',
    path: 'Match.rs',
    ast: 'n/a',
    mir: true,
    wasm: false,
    source: `fn label(n: i32) -> i32 {
  match n { 0 => 10, 1 | 2 => 20, _ => 30 }
}
fn main() {
  println!("{} {} {}", label(0), label(2), label(9));
}`,
    expect: { stdout: '10 20 30\n', status: 0 },
  },
].map(Object.freeze));

/** Minimal source per registered front end, for the registry test. */
export const FRONTEND_SAMPLES = Object.freeze({
  java: 'public class Sample { int add(int a, int b) { return a + b; } }',
  kotlin: 'fun add(a: Int, b: Int): Int = a + b',
  aidl: 'interface ISample { int add(int a, int b); }',
  cpp: 'struct Sample { int add(int a, int b) { return a + b; } };',
  rust: 'fn add(a: i32, b: i32) -> i32 { a + b }',
  metalscript: 'function add(a, b) { return a + b; }',
  llvm: 'define i32 @add(i32 %a, i32 %b) {\nentry:\n  %r = add i32 %a, %b\n  ret i32 %r\n}\n',
});

/**
 * Cases whose MIR path is not implemented yet. Kept separate so the report can
 * list them even if the feature rows move around.
 * @type {{id: string, reason: string}[]}
 */
export const KNOWN_MIR_GAPS = Object.freeze(
  FEATURES
    .filter((f) => f.mir === false)
    .map((f) => ({ id: f.id, reason: f.gap || 'not lowered in MIR' })),
);

/** Features that are in the ledger, grouped by area. @returns {Map<string, FeatureCase[]>} */
export function featuresByArea() {
  const out = new Map();
  for (const feature of FEATURES) {
    const list = out.get(feature.area) || [];
    list.push(feature);
    out.set(feature.area, list);
  }
  return out;
}
