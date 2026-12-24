import { For, Show, createMemo, createSignal } from "solid-js";
import { S } from "@/lib/store";
import { bytes, copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import { go } from "@/lib/ui";
import { STUDIO_TEMPLATES, compileStudioSource, compilerLabel, assemblyScriptVersion, msrVersion, runZigPreview, validStudioImageName, validStudioVersion, signStudioImage, publishStudioImage, signedStudioRecord, } from "@/lib/studio";
import { SourceEditor } from "@/components/SourceEditor";
import { runWasiPreview, loadWasiImageBytes, verifyWasiImage, } from "@/lib/wasi";
import { publishPackage, installedPackageBytes } from "@/lib/tor-mesh";
import { formatMesh, estimateCasFeeMicros } from "@/lib/wallet";
import { sha256Hex } from "@/lib/push";
import { PageHeader, HelpPopover, TimeAgo, CopyButton, Kbd, inputCls } from "@/components/common";
import { Button } from "@/components/ui/button";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardDescription, CardAction, CardContent } from "@/components/ui/card";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectPortal, SelectItem, } from "@/components/ui/select";
import { TextField, TextFieldInput, TextFieldLabel, } from "@/components/ui/text-field";
import { SegmentedControl, SegmentedControlList, SegmentedControlItems, SegmentedControlItem, SegmentedControlItemInput, SegmentedControlItemLabel, } from "@/components/ui/segmented-control";
import { Progress, ProgressGroup, ProgressLabel, ProgressValueLabel } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogFooter, AlertDialogTitle, AlertDialogDescription, AlertDialogAction, AlertDialogCancel, } from "@/components/ui/alert-dialog";
import { FileCode2, Hammer, Play, ShieldCheck, Upload, Download, Rocket, Sparkles, RotateCcw, LoaderCircle, Settings2, ChevronDown, CircleCheck, CircleAlert, Info, Package, Clock, Wallet as WalletIcon, } from "lucide-solid";
const OUTPUT_TABS = [
    { id: "stdout", label: "Stdout" },
    { id: "diagnostics", label: "Diagnostics" },
    { id: "binary", label: "Binary" },
];
function errMessage(e) {
    return e && e.message ? String(e.message) : String(e);
}
export function StudioView() {
    const first = STUDIO_TEMPLATES[0];
    const [template, setTemplate] = createSignal(first);
    const [source, setSource] = createSignal(first.source);
    const [pendingTemplate, setPendingTemplate] = createSignal(null);
    const [compiling, setCompiling] = createSignal(false);
    const [compiled, setCompiled] = createSignal(null);
    const [compiledSource, setCompiledSource] = createSignal(null);
    const [compileError, setCompileError] = createSignal(null);
    const [sha, setSha] = createSignal(null);
    const [running, setRunning] = createSignal(false);
    const [runResult, setRunResult] = createSignal(null);
    const [ranKey, setRanKey] = createSignal(null);
    const [runLabel, setRunLabel] = createSignal("");
    const [signing, setSigning] = createSignal(false);
    const [publishing, setPublishing] = createSignal(false);
    const [publishResult, setPublishResult] = createSignal(null);
    const [publishKey, setPublishKey] = createSignal(null);
    const [publishError, setPublishError] = createSignal(null);
    const [outTab, setOutTab] = createSignal("stdout");
    const [imageName, setImageName] = createSignal("hello-wasi");
    const [version, setVersion] = createSignal("0.1.0");
    const [previewNs, setPreviewNs] = createSignal(S.ns || "default");
    const [previewPort, setPreviewPort] = createSignal("8080");
    const [tableRunning, setTableRunning] = createSignal(null);
    const [casName, setCasName] = createSignal("");
    const [casVersion, setCasVersion] = createSignal("");
    const [casKind, setCasKind] = createSignal("compiler");
    const [casLicense, setCasLicense] = createSignal("MIT");
    const [casBuy, setCasBuy] = createSignal("0");
    const [casRent, setCasRent] = createSignal("0");
    const [casDesc, setCasDesc] = createSignal("");
    const [casPublishing, setCasPublishing] = createSignal(false);
    const [casResult, setCasResult] = createSignal(null);
    const [casError, setCasError] = createSignal(null);
    const wallet = () => S.wallet || {};
    const pricing = () => wallet().config?.pricing || {};
    const dirty = () => source() !== template().source;
    const image = () => imageName().trim();
    const ver = () => version().trim();
    const nameValid = () => validStudioImageName(image());
    const versionValid = () => validStudioVersion(ver());
    const binary = () => {
        const c = compiled();
        return c && c.ok && c.binary ? c.binary : null;
    };
    const compileFresh = () => !!binary() && compiledSource() === source();
    const verifyError = () => {
        if (!image())
            return "Enter an image name.";
        if (!nameValid())
            return "Use lowercase letters, digits, dots or dashes for the image name.";
        if (!versionValid())
            return "Version must start with a letter or digit and use letters, digits, dots, dashes or underscores.";
        return "";
    };
    const currentRecord = createMemo(() => {
        const digest = sha();
        if (!digest || !image() || !ver())
            return null;
        const rec = signedStudioRecord(image());
        return rec && rec.sha256 === digest && rec.version === ver() ? rec : null;
    });
    const currentKey = () => image() + "@" + ver() + "#" + (sha() || "");
    const signedCurrent = () => compileFresh() && !!currentRecord();
    const publishFresh = () => compileFresh() && signedCurrent() && !!publishResult() && publishKey() === currentKey();
    const previewEnv = () => [
        "APP_NAME=" + (image() || "wasi-container"),
        "NAMESPACE=" + (previewNs().trim() || "default"),
        "PORT=" + (previewPort().trim() || "0"),
        "LENS_PREVIEW=1",
    ];
    const pipelineSteps = createMemo(() => {
        const hasSource = source().trim().length > 0;
        const compiledOk = compileFresh();
        const ran = compiledOk && ranKey() === currentKey();
        const signedOk = signedCurrent();
        const publishedOk = publishFresh();
        return [
            {
                id: "write", label: "Write", icon: FileCode2, done: hasSource,
                detail: hasSource ? template().filename + " ready" : "Add " + template().languageLabel + " source",
            },
            {
                id: "compile", label: "Compile", icon: Hammer, done: compiledOk,
                detail: compiledOk
                    ? "wasm32-wasip1 · " + bytes(binary().length)
                    : compiling()
                        ? "Compiling " + template().filename + " in Web Worker…"
                        : compiledSource()
                            ? "Source changed — recompile"
                            : "Not compiled",
            },
            {
                id: "run", label: "Run", icon: Play, done: ran,
                detail: ran
                    ? (runResult().ok ? "Exit 0 · " + runResult().durationMs + " ms" : "Exited " + (runResult().code ?? "with error"))
                    : template().compiler === "zjc"
                        ? "Invoke exported main in a wasm instance"
                        : "Preview stdout in a WASI worker",
            },
            {
                id: "sign", label: "Sign", icon: ShieldCheck, done: signedOk,
                detail: signedOk ? "ES256 · this device's key" : "Bind wasm digest to device identity",
            },
            {
                id: "publish", label: "Publish", icon: Upload, done: publishedOk,
                detail: publishedOk ? "Stored in IndexedDB" + (publishResult()?.hosted ? " + mesh CAS" : "") : "Store signed wasm locally + mesh CAS",
            },
        ];
    });
    const pipelinePct = () => {
        const steps = pipelineSteps();
        return Math.round((steps.filter((s) => s.done).length / steps.length) * 100);
    };
    const wasmInfo = createMemo(() => {
        const wasm = binary();
        if (!wasm)
            return null;
        try {
            const mod = new WebAssembly.Module(wasm);
            return {
                imports: WebAssembly.Module.imports(mod).map((i) => i.module + "." + i.name),
                exports: WebAssembly.Module.exports(mod).map((e) => e.name + ":" + e.kind),
            };
        }
        catch {
            return null;
        }
    });
    const signedImages = () => [...(S.wasiImages || [])].sort((a, b) => (b.signedAt || 0) - (a.signedAt || 0));
    const lines = () => source().split("\n").length;
    function resetDownstream() {
        setCompiled(null);
        setCompiledSource(null);
        setCompileError(null);
        setSha(null);
        setRunResult(null);
        setRanKey(null);
        setRunLabel("");
        setPublishResult(null);
        setPublishError(null);
        setPublishKey(null);
    }
    function applyTemplate(next) {
        setTemplate(next);
        setSource(next.source);
        resetDownstream();
        setPendingTemplate(null);
        setOutTab("stdout");
    }
    function chooseTemplate(next) {
        if (!next)
            return;
        if (next.id === template().id && !dirty())
            return;
        if (dirty() && source().trim()) {
            setPendingTemplate(next);
            return;
        }
        applyTemplate(next);
    }
    async function compile() {
        if (compiling())
            return;
        const src = source();
        if (!src.trim()) {
            toast("Add some source before compiling", "err");
            return;
        }
        setCompiling(true);
        setCompileError(null);
        setRunResult(null);
        setRanKey(null);
        setRunLabel("");
        setPublishResult(null);
        setPublishError(null);
        setPublishKey(null);
        try {
            const res = await compileStudioSource(src, template());
            setCompiled(res);
            if (!res.ok || !res.binary) {
                setCompiledSource(null);
                setSha(null);
                const msg = res.error || (template().languageLabel + " compilation failed");
                setCompileError(msg);
                if (res.diagnostics.trim())
                    setOutTab("diagnostics");
                toast("Compilation failed: " + msg, "err");
                return;
            }
            setCompiledSource(src);
            const digest = await sha256Hex(res.binary);
            setSha(digest);
            if (res.diagnostics.trim()) {
                setOutTab("diagnostics");
                toast("Compiled with diagnostics — check the Diagnostics tab", "warn");
            }
            else {
                setOutTab("stdout");
                toast("Compiled to " + bytes(res.binary.length) + " wasm in " + res.durationMs + " ms", "ok");
            }
        }
        catch (e) {
            setCompileError(errMessage(e));
            setCompiledSource(null);
            setSha(null);
            toast("Compilation failed: " + errMessage(e), "err");
        }
        finally {
            setCompiling(false);
        }
    }
    async function preview() {
        if (running())
            return;
        const wasm = binary();
        if (!compileFresh() || !wasm) {
            toast(binary() ? "Source changed — compile again before running" : "Compile the module before running it", "err");
            return;
        }
        setRunning(true);
        setRunResult(null);
        setRanKey(null);
        setRunLabel(image() + ":" + ver());
        setOutTab("stdout");
        try {
            const res = template().compiler === "zjc"
                ? await runZigPreview(wasm)
                : await runWasiPreview(wasm, { env: previewEnv(), timeoutMs: 8000 });
            setRunResult(res);
            setRanKey(currentKey());
            if (res.ok)
                toast("Preview exited 0 in " + res.durationMs + " ms", "ok");
            else
                toast(res.error || "Preview exited with code " + res.code, "err");
        }
        catch (e) {
            setRunResult({ ok: false, code: null, stdout: "", logs: [], error: errMessage(e), durationMs: 0 });
            toast("Preview failed: " + errMessage(e), "err");
        }
        finally {
            setRunning(false);
        }
    }
    async function sign() {
        if (signing())
            return;
        const wasm = binary();
        if (!compileFresh() || !wasm || !sha()) {
            toast("Compile the current source before signing", "err");
            return;
        }
        const invalid = verifyError();
        if (invalid) {
            toast(invalid, "err");
            return;
        }
        setSigning(true);
        try {
            const res = await signStudioImage(image(), ver(), wasm);
            setOutTab("binary");
            toast("Signed " + res.record.ref + " with this device key", "ok");
        }
        catch (e) {
            toast("Signing failed: " + errMessage(e), "err");
        }
        finally {
            setSigning(false);
        }
    }
    async function publish() {
        if (publishing())
            return;
        const wasm = binary();
        if (!compileFresh() || !wasm || !signedCurrent()) {
            toast("Compile and sign the current source before publishing", "err");
            return;
        }
        setPublishing(true);
        setPublishError(null);
        setPublishResult(null);
        try {
            const res = await publishStudioImage(image(), ver(), wasm);
            setPublishResult(res);
            setPublishKey(currentKey());
            if (res.hosted)
                toast("Published " + image() + ":" + ver() + " · CAS " + res.digest.slice(0, 12) + "…", "ok");
            else
                toast("Stored " + image() + ":" + ver() + " on this device" + (res.error ? " · " + res.error : ""), "info");
        }
        catch (e) {
            const msg = errMessage(e);
            setPublishError(msg);
            toast("Publish failed: " + msg, "err");
        }
        finally {
            setPublishing(false);
        }
    }
    async function previewSigned(rec) {
        if (tableRunning())
            return;
        setTableRunning(rec.name);
        setOutTab("stdout");
        setRunLabel(rec.ref || rec.name + ":" + rec.version);
        try {
            const wasm = await loadWasiImageBytes(rec.name, rec.version);
            if (!wasm) {
                toast("No local or Git bytes for " + rec.name + ":" + rec.version + " — connect Git or publish it first", "err");
                return;
            }
            const check = await verifyWasiImage(rec.name, wasm, rec.version);
            if (!check.ok) {
                toast("Refusing to run " + rec.name + ": " + check.error, "err");
                return;
            }
            let hasStart = true;
            try {
                hasStart = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).some((e) => e.name === "_start");
            }
            catch { /* fall through to WASI preview error */ }
            const res = hasStart
                ? await runWasiPreview(wasm, { env: previewEnv(), timeoutMs: 8000 })
                : await runZigPreview(wasm);
            setRunResult(res);
            if (res.ok)
                toast("Ran " + (rec.ref || rec.name) + " · exit 0", "ok");
            else
                toast(res.error || "Exited with code " + res.code, "err");
        }
        catch (e) {
            toast("Preview failed: " + errMessage(e), "err");
        }
        finally {
            setTableRunning(null);
        }
    }
    async function publishCas() {
        if (casPublishing())
            return;
        const wasm = binary();
        if (!compileFresh() || !wasm) {
            toast("Compile the current source before publishing to CAS", "err");
            return;
        }
        if (S.mesh.status !== "connected") {
            toast("Connect the Tor mesh gateway in Mesh before publishing to CAS", "err");
            return;
        }
        const name = (casName().trim() || image()).trim();
        const version = (casVersion().trim() || ver()).trim();
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
            toast("Package name must use lowercase letters, digits, dots, dashes or underscores", "err");
            return;
        }
        if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(version)) {
            toast("Package version must start with a letter or digit", "err");
            return;
        }
        setCasPublishing(true);
        setCasError(null);
        setCasResult(null);
        try {
            const pkg = await publishPackage({
                name,
                version,
                bytes: wasm,
                language: template().language || "wasm",
                kind: casKind().trim() || "compiler",
                description: casDesc().trim(),
                entry: template().compiler === "zjc" ? "main" : template().compiler === "wabt" ? "_start" : "_start",
                license: casLicense().trim(),
                price: { buy: Number(casBuy()) || 0, rentPerDay: Number(casRent()) || 0 },
            });
            setCasResult(pkg);
            setCasName(pkg.name);
            setCasVersion(pkg.version);
            toast("Published " + pkg.name + "@" + pkg.version + " to CAS · BLAKE3 " + pkg.digest.slice(0, 12) + "…" + ((pkg.feeMicros || 0) > 0 ? " · store fee " + formatMesh(pkg.feeMicros) + " MESH" : ""), "ok");
        }
        catch (e) {
            const msg = errMessage(e);
            setCasError(msg);
            toast("CAS publish failed: " + msg, "err");
        }
        finally {
            setCasPublishing(false);
        }
    }
    async function runInstalledPkg(pkg) {
        const key = pkg.name + "@" + pkg.version;
        if (tableRunning())
            return;
        setTableRunning(key);
        setOutTab("stdout");
        setRunLabel(key);
        try {
            const wasm = await installedPackageBytes(pkg.digest);
            let hasStart = true;
            try {
                hasStart = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).some((e) => e.name === "_start");
            }
            catch { /* fall through to preview error */ }
            const res = hasStart
                ? await runWasiPreview(wasm, { env: previewEnv(), timeoutMs: 8000 })
                : await runZigPreview(wasm);
            setRunResult(res);
            if (res.ok)
                toast("Ran installed " + key + " · exit 0", "ok");
            else
                toast(res.error || "Exited with code " + res.code, "err");
        }
        catch (e) {
            toast("Package preview failed: " + errMessage(e), "err");
        }
        finally {
            setTableRunning(null);
        }
    }
    const installedPkgs = () => S.cas?.installed || [];
    const pendingLabel = () => pendingTemplate()?.label || "template";
    const publishedPath = () => publishResult()?.digest ? "cas://" + publishResult().digest : "indexeddb://wasi/" + image() + "/" + ver();
    const binaryCompilerLabel = () => {
        const c = compiled()?.compiler;
        if (c === "assemblyscript")
            return "asc " + assemblyScriptVersion();
        if (c === "wabt")
            return "wabt 1.0.39";
        if (c === "msr")
            return "msr " + msrVersion();
        if (c === "zjc")
            return "zjc (Zig)";
        return compilerLabel(template());
    };
    return (<div class="mx-auto w-full max-w-[1500px] px-4 py-5 lg:px-6">
      <PageHeader title="Studio" sub={<>Write a WASI Preview 1 module in C, C++, Rust, JavaScript, Java, Kotlin, AssemblyScript or WAT, or a Zig integer-core module, compile it locally in Web Workers, preview its output, sign it with this device key and host it in this device's IndexedDB image store (with optional replication to the self-hosted mesh CAS).</>} actions={<>
            <Badge variant="outline" class="h-7 gap-1.5 border-border/80 bg-card/60 px-2 text-[10.5px] text-muted-foreground" title={compilerLabel(template()) + " · compiled lazily in a Web Worker"}>
              <Sparkles class="size-3 text-blue-400"/>{compilerLabel(template())}
            </Badge>
            <HelpPopover title="Studio" label="About Studio" width="w-[min(380px,calc(100vw-24px))]">
              <p>
                Every WASI template targets <span class="font-mono text-foreground/80">wasm32-wasip1</span>. C, C++, Rust, JavaScript,
                Java and Kotlin compile with the bundled pure-JavaScript <span class="font-mono text-foreground/80">msr</span> compiler;
                AssemblyScript uses the embedded asc worker, WAT is assembled with <span class="font-mono text-foreground/80">wabt</span>,
                and Zig compiles through the pure-JavaScript <span class="font-mono text-foreground/80">zjc</span> compiler to a self-contained
                WebAssembly module (preview invokes its exported <span class="font-mono text-foreground/80">main</span>).
                The AssemblyScript container template also reads{" "}
                <span class="font-mono text-foreground/80">APP_NAME</span>,{" "}
                <span class="font-mono text-foreground/80">NAMESPACE</span> and{" "}
                <span class="font-mono text-foreground/80">PORT</span> from the WASI environment.
              </p>
              <p class="mt-2">
                Compilation runs off the main thread in dedicated Web Workers loaded on first use. Signing
                signs <span class="font-mono text-foreground/80">lenslite-wasi-image-v1|name|version|sha256</span> with the
                device's non-exportable ECDSA P-256 key; publishing stores the verified binary in IndexedDB and,
                when the Tor mesh is connected, replicates it to the self-hosted BLAKE3 CAS.
              </p>
            </HelpPopover>
          </>}/>

      <div class="grid gap-4 xl:grid-cols-[minmax(0,1.16fr)_minmax(0,0.84fr)]">
        {/* ---------------------------------------------------------- Editor */}
        <div class="min-w-0 space-y-4">
          <Card class="gap-0 overflow-hidden py-0">
            <CardHeader class="border-b border-border px-4 py-3">
              <div class="min-w-0">
                <CardTitle class="flex flex-wrap items-center gap-2 text-[13px]">
                  <FileCode2 class="size-4 text-blue-400"/>
                  {template().filename}
                  <Badge variant="outline" class="h-5 border-blue-500/25 bg-blue-500/10 px-1.5 text-[10px] font-normal text-blue-200">
                    {template().languageLabel}
                  </Badge>
                  <Badge variant="outline" class="h-5 border-border bg-secondary/50 px-1.5 font-mono text-[10px] font-normal text-muted-foreground">
                    {compilerLabel(template())}
                  </Badge>
                  <Show when={dirty()}>
                    <Badge variant="outline" class="h-5 border-amber-500/25 bg-amber-500/10 px-1.5 text-[10px] font-normal text-amber-300">
                      edited
                    </Badge>
                  </Show>
                </CardTitle>
                <CardDescription class="mt-0.5 truncate text-[11px]" title={template().desc}>
                  {template().desc}
                </CardDescription>
              </div>
              <CardAction class="flex items-center gap-1.5 self-center">
                <Select options={STUDIO_TEMPLATES} optionValue="id" optionTextValue="label" value={template()} onChange={(next) => chooseTemplate(next)} itemComponent={(props) => (<SelectItem item={props.item}>{props.item.rawValue.label}</SelectItem>)} class="space-y-0">
                  <SelectTrigger size="sm" class="h-8 w-full min-w-0 flex-1 bg-background/60 text-[11.5px] sm:w-[220px] sm:flex-none" aria-label="Source template">
                    <SelectValue>
                      {(state) => state.selectedOption()?.label || "Template"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPortal>
                    <SelectContent class="w-[240px]"/>
                  </SelectPortal>
                </Select>
                <Button variant="ghost" size="icon-sm" class="text-muted-foreground hover:text-foreground" title="Reset to template source" aria-label="Reset to template source" disabled={!dirty()} onClick={() => chooseTemplate(template())}>
                  <RotateCcw class="size-3.5"/>
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent class="px-0">
              <SourceEditor value={source()} language={template().language} onChange={(next) => setSource(next)} onCompile={() => void compile()} aria-label={template().languageLabel + " source"}/>
            </CardContent>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3">
              <Button size="sm" onClick={() => void compile()} disabled={compiling() || !source().trim()}>
                <Show when={compiling()} fallback={<Hammer class="size-3.5"/>}>
                  <LoaderCircle class="size-3.5 animate-spin"/>
                </Show>
                {compiling() ? "Compiling…" : "Compile"}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void preview()} disabled={!compileFresh() || running()} title={compileFresh() ? "Run compiled module in a WASI Preview 1 worker" : "Compile the current source first"}>
                <Show when={running()} fallback={<Play class="size-3.5"/>}>
                  <LoaderCircle class="size-3.5 animate-spin"/>
                </Show>
                {running() ? "Running…" : "Run preview"}
              </Button>
              <Separator orientation="vertical" class="mx-0.5 h-5"/>
              <PrivilegedButton size="sm" variant="outline" action="signing a WASI app with this device key" onClick={() => void sign()} disabled={!compileFresh() || signing()} title="Sign the compiled wasm with this device's identity key">
                <Show when={signing()} fallback={<ShieldCheck class="size-3.5"/>}>
                  <LoaderCircle class="size-3.5 animate-spin"/>
                </Show>
                {signing() ? "Signing…" : signedCurrent() ? "Re-sign" : "Sign"}
              </PrivilegedButton>
              <PrivilegedButton size="sm" variant={signedCurrent() ? "default" : "secondary"} action="publishing a signed WASI app" onClick={() => void publish()} disabled={!signedCurrent() || publishing()} title={signedCurrent()
            ? "Store the signed wasm in IndexedDB and replicate to mesh CAS when connected"
            : "Sign the current build first"}>
                <Show when={publishing()} fallback={<Upload class="size-3.5"/>}>
                  <LoaderCircle class="size-3.5 animate-spin"/>
                </Show>
                {publishing() ? "Publishing…" : "Publish"}
              </PrivilegedButton>
              <span class="ml-auto hidden items-center gap-1.5 text-[10.5px] text-muted-foreground sm:flex">
                <Kbd>Ctrl/⌘ + Enter</Kbd>
                <span>compile</span>
              </span>
            </div>
            <Separator />
            <div class="px-4 py-3">
              <Collapsible defaultOpen={false}>
                <CollapsibleTrigger class="group flex w-full items-center gap-2 rounded-md py-1 text-left text-[12px] font-medium text-foreground/90 transition hover:text-foreground">
                  <Settings2 class="size-3.5 text-muted-foreground"/>
                  Preview environment
                  <span class="ml-auto font-mono text-[10px] text-muted-foreground">
                    {previewNs().trim() || "default"} · port {previewPort().trim() || "0"}
                  </span>
                  <ChevronDown class="size-3.5 text-muted-foreground transition group-data-[expanded]:rotate-180"/>
                </CollapsibleTrigger>
                <CollapsibleContent class="pt-2">
                  <div class="grid gap-3 sm:grid-cols-2">
                    <TextField value={previewNs()} onChange={(v) => setPreviewNs(v)} class="gap-1">
                      <TextFieldLabel class="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                        NAMESPACE
                      </TextFieldLabel>
                      <TextFieldInput class="h-8 bg-background/60 font-mono text-[11.5px]" placeholder="default" aria-label="Preview namespace"/>
                    </TextField>
                    <TextField value={previewPort()} onChange={(v) => setPreviewPort(v)} class="gap-1">
                      <TextFieldLabel class="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                        PORT
                      </TextFieldLabel>
                      <TextFieldInput class="h-8 bg-background/60 font-mono text-[11.5px]" placeholder="8080" aria-label="Preview port"/>
                    </TextField>
                  </div>
                  <p class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">
                    Injected into the WASI environment for previews. APP_NAME uses the image name above:{" "}
                    <span class="font-mono break-all text-foreground/80">{previewEnv().join(" ")}</span>
                  </p>
                </CollapsibleContent>
              </Collapsible>
              <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[10.5px] text-muted-foreground">
                <span>{lines()} lines</span>
                <span>{source().length} chars</span>
                <span class="font-mono">wasm32-wasip1</span>
                <span class="ml-auto">
                  {compileFresh()
            ? "binary matches editor"
            : compiledSource()
                ? "editor changed since last compile"
                : "not compiled yet"}
                </span>
              </div>
            </div>
          </Card>
        </div>

        {/* ---------------------------------------------------------- Side cards */}
        <div class="min-w-0 space-y-4">
          {/* Pipeline */}
          <Card class="gap-0 overflow-hidden py-0">
            <CardHeader class="border-b border-border px-4 py-3">
              <div>
                <CardTitle class="flex items-center gap-2 text-[13px]">
                  <Rocket class="size-4 text-violet-400"/>Build &amp; sign pipeline
                </CardTitle>
                <CardDescription class="mt-0.5 text-[11px]">
                  Write → compile → run → sign → publish
                </CardDescription>
              </div>
              <CardAction class="self-center">
                <Badge variant="outline" class={"h-5 px-1.5 text-[10px] font-normal " +
            (pipelinePct() === 100
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-border bg-secondary/50 text-muted-foreground")}>
                  {pipelinePct()}%
                </Badge>
              </CardAction>
            </CardHeader>
            <CardContent class="space-y-3 p-4">
              <Progress value={pipelinePct()} minValue={0} maxValue={100} class="gap-1.5">
                <ProgressGroup class="items-center">
                  <ProgressLabel class="text-[10.5px] font-medium text-muted-foreground">Flow progress</ProgressLabel>
                  <ProgressValueLabel class="font-mono text-[10.5px] text-muted-foreground"/>
                </ProgressGroup>
              </Progress>

              <ol class="space-y-1.5">
                <For each={pipelineSteps()}>
                  {(step) => (<li class="flex items-center gap-2.5 rounded-md border border-border/70 bg-background/40 px-2.5 py-1.5">
                      <span class={"grid size-6 shrink-0 place-items-center rounded-md border " +
                (step.done
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-border bg-secondary/50 text-muted-foreground")}>
                        <Show when={step.done} fallback={<step.icon class="size-3"/>}>
                          <CircleCheck class="size-3.5"/>
                        </Show>
                      </span>
                      <span class="min-w-0 flex-1">
                        <span class="block text-[11.5px] font-medium text-foreground/90">{step.label}</span>
                        <span class="block truncate font-mono text-[10px] text-muted-foreground">{step.detail}</span>
                      </span>
                    </li>)}
                </For>
              </ol>

              <Separator />

              <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
                <TextField value={imageName()} onChange={(v) => setImageName(v)} validationState={image() && !nameValid() ? "invalid" : "valid"} class="gap-1">
                  <TextFieldLabel class="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                    Image name
                  </TextFieldLabel>
                  <TextFieldInput class="h-8 bg-background/60 font-mono text-[11.5px]" placeholder="hello-wasi"/>
                </TextField>
                <TextField value={version()} onChange={(v) => setVersion(v)} validationState={ver() && !versionValid() ? "invalid" : "valid"} class="gap-1">
                  <TextFieldLabel class="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                    Version
                  </TextFieldLabel>
                  <TextFieldInput class="h-8 bg-background/60 font-mono text-[11.5px]" placeholder="0.1.0"/>
                </TextField>
              </div>
              <Show when={!verifyError()} fallback={<div class="flex items-start gap-1.5 text-[10.5px] text-amber-300">
                    <CircleAlert class="mt-0.5 size-3 shrink-0"/>
                    <span>{verifyError()}</span>
                  </div>}>
                <div class="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                  <Package class="size-3 shrink-0"/>
                  <span class="min-w-0 truncate font-mono">{publishedPath()}</span>
                </div>
              </Show>

              <Show when={currentRecord()}>
                {(rec) => (<div class="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-2.5 text-[10.5px]">
                    <div class="flex items-center gap-1.5 font-medium text-emerald-300">
                      <ShieldCheck class="size-3.5"/>Signed by this device
                      <span class="ml-auto font-mono font-normal text-emerald-200/80">{rec().sigAlg || "ES256"}</span>
                    </div>
                    <div class="mt-1.5 space-y-1 font-mono text-[10px] text-muted-foreground">
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate">{rec().ref}</span>
                        <span class="shrink-0">{(rec().size || 0) + " bytes"}</span>
                      </div>
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate" title={rec().sha256}>sha256 {String(rec().sha256).slice(0, 16)}…</span>
                        <CopyButton text={rec().sha256} label="Copy sha256"/>
                      </div>
                      <div class="flex items-center justify-between gap-2">
                        <span class="truncate" title={rec().signature}>sig {String(rec().signature).slice(0, 18)}…</span>
                        <CopyButton text={rec().ref} label="Copy image ref"/>
                      </div>
                      <Show when={rec().manifest}>
                        {(manifest) => (<>
                            <div class="flex items-center justify-between gap-2">
                              <span class="truncate" title={rec().manifestBlake3}>manifest b3 {String(rec().manifestBlake3 || "").slice(0, 16)}…</span>
                              <CopyButton text={rec().manifestBlake3 || ""} label="Copy manifest BLAKE3"/>
                            </div>
                            <div class="flex flex-wrap gap-1 pt-1 font-sans text-[9.5px]">
                              <Badge variant="outline" class="h-4 border-border bg-secondary/50 px-1 text-[9px] font-normal text-muted-foreground">
                                {manifest().category}
                              </Badge>
                              <Badge variant="outline" class="h-4 border-border bg-secondary/50 px-1 text-[9px] font-normal text-muted-foreground">
                                {manifest().vendor.name || manifest().vendor.id}
                              </Badge>
                              <Badge variant="outline" class="h-4 border-border bg-secondary/50 px-1 text-[9px] font-normal text-muted-foreground">
                                {manifest().provides.length} provides
                              </Badge>
                              <Badge variant="outline" class="h-4 border-border bg-secondary/50 px-1 text-[9px] font-normal text-muted-foreground">
                                {manifest().requires.length} requires
                              </Badge>
                              <Show when={manifest().ui}>
                                <Badge variant="outline" class="h-4 border-blue-500/25 bg-blue-500/10 px-1 text-[9px] font-normal text-blue-200">
                                  ui {manifest().ui.surface}
                                </Badge>
                              </Show>
                            </div>
                          </>)}
                      </Show>
                    </div>
                  </div>)}
              </Show>

              <div class="rounded-lg border border-border bg-secondary/30 p-2.5 text-[10.5px] leading-relaxed text-muted-foreground">
                <span class="font-medium text-foreground/85">Self-hosted image store.</span>{" "}
                Signed binaries are stored in this browser's IndexedDB. When the Tor mesh is connected,
                publishing also uploads the same bytes to the self-hosted BLAKE3 CAS on your gateway for other devices.
              </div>

              <Show when={publishError()}>
                {(err) => (<div class="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-[10.5px] leading-relaxed text-red-200">
                    <div class="flex items-center gap-1.5 font-medium text-red-100">
                      <CircleAlert class="size-3.5 shrink-0"/>Publish failed
                    </div>
                    <div class="mt-1 break-words font-mono text-[10px]">{err()}</div>
                  </div>)}
              </Show>

              <Show when={publishResult()}>
                {(res) => (<div class="rounded-lg border border-blue-500/25 bg-blue-500/5 p-2.5 text-[10.5px]">
                    <div class="flex items-center gap-1.5 font-medium text-blue-200">
                      <CircleCheck class="size-3.5 shrink-0"/>{res().hosted ? "Published to IndexedDB + CAS" : "Stored on this device"}
                      <span class="ml-auto font-mono font-normal text-muted-foreground">{res().digest.slice(0, 7)}</span>
                    </div>
                    <div class="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                      <span class="min-w-0 truncate" title={res().digest}>BLAKE3 {res().digest}</span>
                      <CopyButton text={res().digest} label="Copy BLAKE3 digest"/>
                    </div>
                    <div class="mt-0.5 truncate text-[10px] text-muted-foreground">
                      IndexedDB image store{res().hosted ? " · replicated via mesh CAS" + ((res().feeMicros || 0) > 0 ? " · store fee " + formatMesh(res().feeMicros) + " MESH" : "") : res().error ? " · " + res().error : ""}
                    </div>
                  </div>)}
              </Show>
            </CardContent>
          </Card>

          {/* Output */}
          <Card class="gap-0 overflow-hidden py-0">
            <CardHeader class="border-b border-border px-4 py-3">
              <div class="min-w-0">
                <CardTitle class="flex items-center gap-2 text-[13px]">
                  <Info class="size-4 text-sky-400"/>Output
                </CardTitle>
                <CardDescription class="mt-0.5 text-[11px]">
                  Preview stdout, compiler diagnostics and wasm metadata
                </CardDescription>
              </div>
              <CardAction class="self-center">
                <SegmentedControl value={outTab()} onChange={(v) => {
            if (v === "stdout" || v === "diagnostics" || v === "binary")
                setOutTab(v);
        }}>
                  <SegmentedControlList class="h-8 rounded-md bg-secondary/60 p-0 ring-0">
                    <SegmentedControlItems class="h-full">
                      <For each={OUTPUT_TABS}>
                        {(opt) => (<SegmentedControlItem value={opt.id} class="rounded-[5px]">
                            <SegmentedControlItemInput class="peer sr-only"/>
                            <SegmentedControlItemLabel class="flex cursor-pointer items-center rounded-[5px] px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring hover:text-foreground">
                              {opt.label}
                            </SegmentedControlItemLabel>
                          </SegmentedControlItem>)}
                      </For>
                    </SegmentedControlItems>
                  </SegmentedControlList>
                </SegmentedControl>
              </CardAction>
            </CardHeader>
            <CardContent class="p-4">
              <Show when={outTab() === "stdout"}>
                <Show when={running()}>
                  <div class="space-y-2.5 py-0.5">
                    <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                      <LoaderCircle class="size-3.5 animate-spin text-blue-400"/>
                      Running module in WASI Preview 1 worker…
                    </div>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={240}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={170}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={210}/>
                  </div>
                </Show>
                <Show when={!running() && runResult()}>
                  {(res) => (<div class="space-y-2.5">
                      <div class="flex flex-wrap items-center gap-2 text-[10.5px]">
                        <Badge variant="outline" class={"h-5 px-1.5 text-[10px] font-normal " +
                (res().ok
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-red-500/30 bg-red-500/10 text-red-300")}>
                          {res().ok ? "exit 0" : res().code != null ? "exit " + res().code : "error"}
                        </Badge>
                        <span class="text-muted-foreground">{res().durationMs} ms</span>
                        <Show when={runLabel()}>
                          <span class="truncate font-mono text-muted-foreground">· {runLabel()}</span>
                        </Show>
                      </div>
                      <Show when={res().error}>
                        <div class="rounded-md border border-red-500/30 bg-red-500/10 p-2.5 font-mono text-[10.5px] leading-relaxed break-words text-red-200">
                          {res().error}
                        </div>
                      </Show>
                      <pre class="thin-scroll max-h-56 overflow-auto rounded-md border border-border bg-[#0e1116] p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground/85">
                        {res().stdout || "(no stdout)"}
                      </pre>
                      <Show when={res().logs.length}>
                        <div class="text-[10.5px] text-muted-foreground">
                          <div class="mb-1 font-medium text-foreground/80">Host logs</div>
                          <For each={res().logs}>
                            {(line) => <div class="font-mono text-[10px] break-words">{line}</div>}
                          </For>
                        </div>
                      </Show>
                    </div>)}
                </Show>
                <Show when={!running() && !runResult()}>
                  <div class="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-background/30 px-4 py-8 text-center">
                    <Play class="mb-2 size-4 text-muted-foreground/70"/>
                    <div class="text-[11.5px] font-medium text-foreground/85">No preview output yet</div>
                    <div class="mt-1 max-w-xs text-[10.5px] leading-relaxed text-muted-foreground">
                      Compile the module, then choose <span class="text-foreground/80">Run preview</span> to stream its stdout here.
                    </div>
                  </div>
                </Show>
              </Show>

              <Show when={outTab() === "diagnostics"}>
                <Show when={compiling()}>
                  <div class="space-y-2.5 py-0.5">
                    <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                      <LoaderCircle class="size-3.5 animate-spin text-blue-400"/>
                      Compiling {template().filename} in Web Worker…
                    </div>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={260}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={190}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={225}/>
                  </div>
                </Show>
                <Show when={!compiling() && (compileError() || compiled())}>
                  <div class="space-y-2.5">
                    <Show when={compileError()}>
                      {(err) => (<div class="rounded-md border border-red-500/30 bg-red-500/10 p-2.5 font-mono text-[10.5px] leading-relaxed break-words text-red-200">
                          {err()}
                        </div>)}
                    </Show>
                    <Show when={compiled()?.diagnostics?.trim()} fallback={<Show when={compiled()?.ok}>
                          <div class="flex items-center gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/5 p-2.5 text-[11px] text-emerald-300">
                            <CircleCheck class="size-3.5 shrink-0"/>
                            Clean compile — no warnings or errors.
                          </div>
                        </Show>}>
                      <pre class="thin-scroll max-h-56 overflow-auto rounded-md border border-amber-500/25 bg-amber-500/5 p-3 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-amber-100/90">
                        {compiled()?.diagnostics?.trim()}
                      </pre>
                    </Show>
                  </div>
                </Show>
                <Show when={!compiling() && !compileError() && !compiled()}>
                  <div class="rounded-lg border border-dashed border-border bg-background/30 px-4 py-8 text-center text-[11px] text-muted-foreground">
                    Compile the editor source to inspect compiler diagnostics.
                  </div>
                </Show>
              </Show>

              <Show when={outTab() === "binary"}>
                <Show when={compiling()}>
                  <div class="space-y-2.5 py-0.5">
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={220}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={280}/>
                    <Skeleton class="rounded-md bg-secondary/80" height={11} width={160}/>
                  </div>
                </Show>
                <Show when={!compiling() && binary()}>
                  {(wasm) => (<div class="space-y-2.5 text-[11px]">
                      <div class="grid grid-cols-2 gap-2">
                        <div class="rounded-md border border-border bg-background/40 p-2.5">
                          <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Wasm size</div>
                          <div class="mt-0.5 font-mono text-[13px] font-semibold text-foreground">{bytes(wasm().length)}</div>
                          <div class="font-mono text-[10px] text-muted-foreground">{wasm().length} bytes</div>
                        </div>
                        <div class="rounded-md border border-border bg-background/40 p-2.5">
                          <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Compile time</div>
                          <div class="mt-0.5 font-mono text-[13px] font-semibold text-foreground">
                            {compiled()?.durationMs ?? 0} ms
                          </div>
                          <div class="font-mono text-[10px] text-muted-foreground">{binaryCompilerLabel()}</div>
                        </div>
                      </div>
                      <div class="rounded-md border border-border bg-background/40 p-2.5">
                        <div class="mb-1 flex items-center justify-between gap-2 text-[10px] tracking-wide text-muted-foreground uppercase">
                          <span>SHA-256</span>
                          <CopyButton text={sha() || ""} label="Copy sha256"/>
                        </div>
                        <div class="font-mono text-[10.5px] break-all text-foreground/85">{sha() || "—"}</div>
                      </div>
                      <Show when={wasmInfo()}>
                        {(info) => (<div class="grid gap-2 sm:grid-cols-2">
                            <div class="rounded-md border border-border bg-background/40 p-2.5">
                              <div class="mb-1 text-[10px] tracking-wide text-muted-foreground uppercase">Imports</div>
                              <div class="space-y-0.5 font-mono text-[10px] text-foreground/80">
                                <For each={info().imports} fallback={<span class="text-muted-foreground">none</span>}>
                                  {(imp) => <div class="break-all">{imp}</div>}
                                </For>
                              </div>
                            </div>
                            <div class="rounded-md border border-border bg-background/40 p-2.5">
                              <div class="mb-1 text-[10px] tracking-wide text-muted-foreground uppercase">Exports</div>
                              <div class="space-y-0.5 font-mono text-[10px] text-foreground/80">
                                <For each={info().exports} fallback={<span class="text-muted-foreground">none</span>}>
                                  {(exp) => <div class="break-all">{exp}</div>}
                                </For>
                              </div>
                            </div>
                          </div>)}
                      </Show>
                    </div>)}
                </Show>
                <Show when={!compiling() && !binary()}>
                  <div class="rounded-lg border border-dashed border-border bg-background/30 px-4 py-8 text-center text-[11px] text-muted-foreground">
                    Compile the editor source to inspect the generated wasm binary.
                  </div>
                </Show>
              </Show>
            </CardContent>
          </Card>

          {/* Signed images */}
          <Card class="gap-0 overflow-hidden py-0">
            <CardHeader class="border-b border-border px-4 py-3">
              <div class="min-w-0">
                <CardTitle class="flex items-center gap-2 text-[13px]">
                  <ShieldCheck class="size-4 text-emerald-400"/>Signed WASI images
                </CardTitle>
                <CardDescription class="mt-0.5 text-[11px]">
                  Verified image registry records stored by this device
                </CardDescription>
              </div>
              <CardAction class="self-center">
                <Badge variant="outline" class="h-5 border-border bg-secondary/50 px-1.5 font-mono text-[10px] font-normal text-muted-foreground">
                  {signedImages().length}
                </Badge>
              </CardAction>
            </CardHeader>
            <CardContent class="p-0">
              <Show when={signedImages().length} fallback={<div class="px-4 py-8 text-center text-[11px] text-muted-foreground">
                    No signed WASI images yet. Compile and sign your first module above.
                  </div>}>
                <Table class="min-w-[560px] text-[11px]">
                  <TableHeader>
                    <TableRow class="border-b border-border hover:bg-transparent">
                      <TableHead class="h-8 px-4 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Image</TableHead>
                      <TableHead class="h-8 px-3 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Digest</TableHead>
                      <TableHead class="h-8 px-3 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Signed</TableHead>
                      <TableHead class="h-8 px-3 text-right text-[10px] font-medium tracking-wide text-muted-foreground uppercase">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    <For each={signedImages()}>
                      {(rec) => (<TableRow class="border-b border-border/60 hover:bg-secondary/30">
                          <TableCell class="px-4 py-2 align-top">
                            <div class="flex items-center gap-1.5">
                              <span class="max-w-[170px] truncate font-medium text-foreground">{rec.name}</span>
                              <Badge variant="outline" class={"h-4 px-1 text-[9px] font-normal " +
                (rec.hostedAt
                    ? "border-blue-500/25 bg-blue-500/10 text-blue-200"
                    : "border-border bg-secondary/50 text-muted-foreground")}>
                                {rec.hostedAt ? "indexeddb · cas" : rec.source === "studio" ? "studio" : "embedded"}
                              </Badge>
                            </div>
                            <div class="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                              <span>{rec.version}</span>
                              <span class="text-muted-foreground/50">·</span>
                              <span>{Math.max(1, Math.round((rec.size || 0) / 1024))} KiB</span>
                            </div>
                            <div class="mt-1 flex flex-wrap items-center gap-1 text-[9.5px] text-muted-foreground">
                              <span>{rec.manifest?.category || "unmanifested"}</span>
                              <Show when={rec.manifest}>
                                <span class="text-muted-foreground/50">·</span>
                                <span title={rec.manifestBlake3 || ""}>b3 {String(rec.manifestBlake3 || "").slice(0, 10)}…</span>
                                <Show when={rec.manifest.requires?.length}>
                                  <Badge variant="outline" class="h-4 border-border bg-secondary/50 px-1 text-[9px] font-normal text-muted-foreground">
                                    {rec.manifest.requires.length} requires
                                  </Badge>
                                </Show>
                                <Show when={rec.manifest.ui?.surface}>
                                  <Badge variant="outline" class="h-4 border-blue-500/25 bg-blue-500/10 px-1 text-[9px] font-normal text-blue-200">
                                    {rec.manifest.ui.surface}
                                  </Badge>
                                </Show>
                              </Show>
                            </div>
                          </TableCell>
                          <TableCell class="px-3 py-2 align-top">
                            <div class="font-mono text-[10px] text-muted-foreground" title={rec.sha256}>
                              {String(rec.sha256 || "").slice(0, 12)}…
                            </div>
                            <div class="font-mono text-[9.5px] text-muted-foreground/70">{rec.runtime || "wasi-preview1"}</div>
                            <Show when={rec.manifest?.devices?.length}>
                              <div class="mt-1 truncate font-mono text-[9px] text-muted-foreground/70" title={JSON.stringify(rec.manifest.devices)}>
                                {rec.manifest.devices.map((d) => d.class || d.bus).join(", ")}
                              </div>
                            </Show>
                          </TableCell>
                          <TableCell class="px-3 py-2 align-top text-[10.5px] text-muted-foreground">
                            <div class="flex items-center gap-1">
                              <Clock class="size-3"/>
                              <TimeAgo ts={rec.signedAt}/>
                            </div>
                            <div class="mt-0.5 truncate text-[9.5px] text-muted-foreground/70" title={rec.signedBy}>
                              {rec.sigAlg || "ES256"} · {String(rec.signedBy || "").slice(0, 12)}
                            </div>
                          </TableCell>
                          <TableCell class="px-3 py-2 text-right align-top whitespace-nowrap">
                            <button type="button" class="mr-1 rounded px-1.5 py-1 text-[10px] text-blue-300 transition hover:bg-blue-500/10 hover:text-blue-200" onClick={() => void copyText(rec.ref || ("lens/" + rec.name + ":" + rec.version), "Copied image ref")}>
                              Copy ref
                            </button>
                            <Show when={rec.name !== "fingerprint-daemon"}>
                              <button type="button" class="rounded px-1.5 py-1 text-[10px] text-muted-foreground transition hover:bg-secondary/60 hover:text-foreground disabled:opacity-50" disabled={!!tableRunning()} onClick={() => void previewSigned(rec)}>
                                {tableRunning() === rec.name ? "Running…" : "Run"}
                              </button>
                            </Show>
                          </TableCell>
                        </TableRow>)}
                    </For>
                  </TableBody>
                </Table>
              </Show>
            </CardContent>
          </Card>

          {/* CAS package registry */}
          <Card class="gap-0 overflow-hidden py-0">
            <CardHeader class="border-b border-border px-4 py-3">
              <div class="min-w-0">
                <CardTitle class="flex items-center gap-2 text-[13px]">
                  <Package class="size-4 text-violet-400"/>CAS package registry
                </CardTitle>
                <CardDescription class="mt-0.5 text-[11px]">
                  Publish the compiled wasm to the BLAKE3 mesh registry, or run an installed package
                </CardDescription>
              </div>
              <CardAction class="self-center">
                <Badge variant="outline" class={"h-5 px-1.5 text-[10px] font-normal " + (S.mesh.status === "connected" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : "border-border bg-secondary/50 text-muted-foreground")}>
                  {S.mesh.status === "connected" ? "mesh connected" : "mesh offline"}
                </Badge>
              </CardAction>
            </CardHeader>
            <CardContent class="space-y-3 p-4">
              <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-2.5 py-2 text-[10.5px] text-muted-foreground">
                <span class="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span class="flex items-center gap-1.5 text-amber-200"><WalletIcon class="size-3.5"/>Balance <span class="font-mono text-foreground">{formatMesh(wallet().balanceMicros || 0)} MESH</span></span>
                  <span>Store <span class="font-mono text-foreground/80">{formatMesh(pricing().casStorePerMbMicros || 0)}</span> MESH/MB</span>
                  <span>Fetch <span class="font-mono text-foreground/80">{formatMesh(pricing().casFetchPerMbMicros || 0)}</span> MESH/MB</span>
                </span>
                <button type="button" class="text-blue-300 hover:underline" onClick={() => go("wallet")}>Wallet · buy in / ledger</button>
              </div>
              <div class="grid gap-2 sm:grid-cols-2">
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Package name</span>
                  <input class={inputCls + " h-8 bg-background/60 font-mono text-[11px]"} value={casName()} onInput={(e) => setCasName(e.currentTarget.value)} placeholder={image() || "hello-wasi"} aria-label="CAS image name" spellcheck={false}/>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Version</span>
                  <input class={inputCls + " h-8 bg-background/60 font-mono text-[11px]"} value={casVersion()} onInput={(e) => setCasVersion(e.currentTarget.value)} placeholder={ver() || "0.1.0"} aria-label="CAS image version" spellcheck={false}/>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Kind</span>
                  <select class={inputCls + " h-8 bg-background/60 text-[11px]"} aria-label="CAS artifact kind" value={casKind()} onChange={(e) => setCasKind(e.currentTarget.value)}>
                    <option value="compiler">compiler</option>
                    <option value="library">library</option>
                    <option value="runtime">runtime</option>
                    <option value="wasm">wasm module</option>
                    <option value="package">package</option>
                  </select>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">License</span>
                  <input class={inputCls + " h-8 bg-background/60 text-[11px]"} value={casLicense()} onInput={(e) => setCasLicense(e.currentTarget.value)} placeholder="MIT" aria-label="CAS license" spellcheck={false}/>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Buy price</span>
                  <input class={inputCls + " h-8 bg-background/60 font-mono text-[11px]"} value={casBuy()} onInput={(e) => setCasBuy(e.currentTarget.value)} placeholder="0" aria-label="CAS buy price" inputmode="decimal"/>
                </label>
                <label class="block">
                  <span class="mb-0.5 block text-[10px] text-muted-foreground">Rent per day</span>
                  <input class={inputCls + " h-8 bg-background/60 font-mono text-[11px]"} value={casRent()} onInput={(e) => setCasRent(e.currentTarget.value)} placeholder="0" aria-label="CAS rent price" inputmode="decimal"/>
                </label>
              </div>
              <label class="block">
                <span class="mb-0.5 block text-[10px] text-muted-foreground">Description</span>
                <input class={inputCls + " h-8 bg-background/60 text-[11px]"} value={casDesc()} onInput={(e) => setCasDesc(e.currentTarget.value)} aria-label="CAS description" placeholder={"Compiled " + template().languageLabel + " wasm module"} spellcheck={false}/>
              </label>
              <div class="flex flex-wrap items-center gap-2">
                <PrivilegedButton size="sm" class="h-8 bg-violet-600/80 text-violet-50 hover:bg-violet-600" action="publishing a package to the paid CAS" disabled={!compileFresh() || casPublishing()} onClick={() => void publishCas()} title={compileFresh() ? "Upload compiled wasm to CAS and publish metadata" : "Compile the current source first"}>
                  <Show when={casPublishing()} fallback={<Upload class="size-3.5"/>}>
                    <LoaderCircle class="size-3.5 animate-spin"/>
                  </Show>
                  {casPublishing() ? "Publishing to CAS…" : "Publish to CAS"}
                </PrivilegedButton>
                <span class="text-[10px] text-muted-foreground">
                  {template().languageLabel} · {template().compiler === "zjc" ? "entry main" : "entry _start"}{binary() ? " · store ~" + formatMesh(estimateCasFeeMicros(binary().length, pricing().casStorePerMbMicros || 0)) + " MESH" : ""}
                </span>
              </div>
              <Show when={casError()}>
                <div class="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 font-mono text-[10px] break-words text-red-200">{casError()}</div>
              </Show>
              <Show when={casResult()}>
                {(pkg) => (<div class="rounded-lg border border-violet-500/25 bg-violet-500/5 p-2.5 text-[10px]">
                    <div class="flex items-center gap-1.5 font-medium text-violet-200">
                      <CircleCheck class="size-3.5 shrink-0"/>Published to CAS
                      <span class="ml-auto font-mono font-normal text-muted-foreground">v{pkg().version}</span>
                    </div>
                    <div class="mt-1 flex items-center justify-between gap-2 font-mono text-muted-foreground">
                      <span class="min-w-0 truncate">{pkg().name}@{pkg().version}</span>
                      <span class="shrink-0">{bytes(pkg().size || 0)}</span>
                    </div>
                    <div class="mt-0.5 flex items-center justify-between gap-2 font-mono text-muted-foreground">
                      <span class="min-w-0 truncate" title={pkg().digest}>BLAKE3 {pkg().digest}</span>
                      <CopyButton text={pkg().digest} label="Copy BLAKE3 digest"/>
                    </div>
                    <Show when={(pkg().feeMicros || 0) > 0}>
                      <div class="mt-0.5 font-mono text-muted-foreground">store fee {formatMesh(pkg().feeMicros)} MESH</div>
                    </Show>
                  </div>)}
              </Show>
              <div class="border-t border-border/60 pt-2.5">
                <div class="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                  <Download class="size-3.5 text-violet-400"/>Installed CAS packages
                  <span class="font-mono text-[10px] text-muted-foreground">{installedPkgs().length}</span>
                </div>
                <Show when={installedPkgs().length} fallback={<div class="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[10.5px] leading-relaxed text-muted-foreground">
                    No packages installed yet. Buy, rent or install a package from the Mesh view and run its verified wasm bytes here.
                  </div>}>
                  <div class="thin-scroll max-h-48 space-y-1.5 overflow-auto pr-1">
                    <For each={installedPkgs()}>
                      {(pkg) => {
                        const key = pkg.name + "@" + pkg.version;
                        return (<div class="flex items-center gap-2 rounded-md border border-border/70 bg-background/40 px-2 py-1.5">
                          <div class="min-w-0 flex-1">
                            <div class="truncate font-mono text-[10.5px] text-foreground">{key}</div>
                            <div class="truncate font-mono text-[9.5px] text-muted-foreground" title={pkg.digest}>
                              {pkg.language || "wasm"} · {bytes(pkg.size || 0)} · BLAKE3 {String(pkg.digest || "").slice(0, 14)}…
                            </div>
                          </div>
                          <Button variant="outline" size="sm" class="h-7 shrink-0 text-[10.5px]" disabled={!!tableRunning()} onClick={() => void runInstalledPkg(pkg)}>
                            <Show when={tableRunning() === key} fallback={<Play class="size-3"/>}>
                              <LoaderCircle class="size-3 animate-spin"/>
                            </Show>
                            {tableRunning() === key ? "Running…" : "Run wasm"}
                          </Button>
                        </div>);
                      }}
                    </For>
                  </div>
                </Show>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Unsaved-template replacement confirmation */}
      <AlertDialog open={!!pendingTemplate()} onOpenChange={(open) => {
            if (!open)
                setPendingTemplate(null);
        }}>
        <AlertDialogContent class="sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle>Replace current source?</AlertDialogTitle>
              <AlertDialogDescription>
                Switching to <span class="font-medium text-foreground">{pendingLabel()}</span> will replace the contents of{" "}
                <span class="font-mono text-foreground/80">{template().filename}</span>. Your current edits and compiled output will be
                cleared.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setPendingTemplate(null)}>Keep editing</AlertDialogCancel>
              <AlertDialogAction onClick={() => {
            const next = pendingTemplate();
            if (next)
                applyTemplate(next);
        }}>
                Replace source
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
      </AlertDialog>
    </div>);
}
