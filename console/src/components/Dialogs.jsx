import { For, Show, createSignal } from "solid-js";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogCloseButton } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { modal, closeModal } from "@/lib/ui";
import { S, volWrite } from "@/lib/store";
import { createDeployment, createService, createVolume, createNode, createStorageClass, applyYaml, defaultDeployYaml, } from "@/lib/mutations";
import { IMAGES, parseEnv, SAMPLE_CODE } from "@/lib/core";
import { toast } from "@/lib/toast";
import { inputCls, selectCls, textareaCls, labelCls, HelpPopover } from "@/components/common";
import { Check, X, Play, Upload } from "lucide-solid";
function ModalFrame(props) {
    return (<DialogContent class={"gap-0 overflow-hidden p-0 " + (props.wide ? "sm:max-w-3xl" : "sm:max-w-lg")}>
      <div class="border-b border-border px-5 py-3.5 pr-12">
        <DialogTitle class="text-[14px] font-semibold text-foreground">{props.title}</DialogTitle>
        <Show when={props.sub}>
          <DialogDescription class="mt-0.5 text-[11.5px] text-muted-foreground">{props.sub}</DialogDescription>
        </Show>
      </div>
      {props.children}
      <DialogCloseButton class="top-3.5 right-3.5 text-muted-foreground hover:text-foreground"/>
    </DialogContent>);
}
/* ---------------- Deploy ---------------- */
function DeployModal() {
    const [name, setName] = createSignal("");
    const [ns, setNs] = createSignal(S.ns);
    const [image, setImage] = createSignal("hello-node");
    const [replicas, setReplicas] = createSignal("1");
    const [port, setPort] = createSignal(String(IMAGES["hello-node"].port));
    const [cpu, setCpu] = createSignal("100m");
    const [memory, setMemory] = createSignal("128Mi");
    const [gpu, setGpu] = createSignal("0");
    const [env, setEnv] = createSignal("");
    const [code, setCode] = createSignal(SAMPLE_CODE);
    const [mountClaim, setMountClaim] = createSignal("");
    const [mountPath, setMountPath] = createSignal("/data");
    const img = () => IMAGES[image()] || IMAGES["hello-node"];
    const volumes = () => S.volumes.filter((v) => v.ns === ns());
    function onImage(v) {
        setImage(v);
        const i = IMAGES[v] || IMAGES["hello-node"];
        if (i.port)
            setPort(String(i.port));
    }
    function submit(e) {
        e.preventDefault();
        const mounts = [];
        if (mountClaim())
            mounts.push({ name: mountClaim(), claim: mountClaim(), mountPath: mountPath() || "/" + mountClaim() });
        const dep = createDeployment({
            name: name(), ns: ns(), image: image(), replicas: replicas(), port: port(),
            env: parseEnv(env()), code: code(), cpu: cpu(), memory: memory(), gpu: gpu(), mounts,
        });
        if (dep) {
            closeModal();
            S.ns = dep.ns;
            S.view = "deployment";
            S.detailId = dep.id;
            S.tab = "overview";
            S.ui.logPod = null;
            S.ui.yamlTarget = null;
            S.ui.yamlDraft = null;
            toast("Deployment " + dep.name + " created", "ok");
        }
    }
    return (<ModalFrame title="Create deployment" sub="A deployment keeps N identical pods running — scheduled by the controller onto nodes with capacity.">
      <form onSubmit={submit}>
        <div class="max-h-[68vh] space-y-3 overflow-y-auto px-5 py-4 thin-scroll">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="f-name">Name</label>
              <input id="f-name" class={inputCls} placeholder="web" autocomplete="off" value={name()} onInput={(e) => setName(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="f-ns">Namespace</label>
              <select id="f-ns" class={selectCls} value={ns()} onChange={(e) => setNs(e.currentTarget.value)}>
                <For each={S.namespaces}>{(n) => <option value={n}>{n}</option>}</For>
              </select>
            </div>
          </div>
          <div>
            <label class={labelCls} for="f-image">Image</label>
            <select id="f-image" class={selectCls} value={image()} onChange={(e) => onImage(e.currentTarget.value)}>
              <For each={Object.values(IMAGES).filter((i) => i.id !== "fingerprint-daemon" && (!i.wasi || (S.wasiImages || []).some((r) => r.name === i.id && r.source === "studio")))}>{(i) => <option value={i.id}>{i.wasi ? i.label + " (WASI · " + (i.version || "latest") + ")" : i.label}</option>}</For>
            </select>
            <p class="mt-1 text-[10.5px] text-muted-foreground">{img().desc} · listens on {img().port || "no port"}</p>
          </div>
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class={labelCls} for="f-replicas">Replicas</label>
              <input id="f-replicas" type="number" min="0" class={inputCls} value={replicas()} onInput={(e) => setReplicas(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="f-port">Container port</label>
              <input id="f-port" type="number" min="1" max="65535" class={inputCls} value={port()} onInput={(e) => setPort(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="f-gpu">GPU (nvidia.com/gpu)</label>
              <input id="f-gpu" type="number" min="0" class={inputCls} value={gpu()} onInput={(e) => setGpu(e.currentTarget.value)}/>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="f-cpu">CPU request</label>
              <input id="f-cpu" class={inputCls} placeholder="100m" value={cpu()} onInput={(e) => setCpu(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="f-mem">Memory request</label>
              <input id="f-mem" class={inputCls} placeholder="128Mi" value={memory()} onInput={(e) => setMemory(e.currentTarget.value)}/>
            </div>
          </div>
          <div>
            <label class={labelCls} for="f-env">Environment <span class="font-normal tracking-normal text-muted-foreground/70 normal-case">(KEY=value per line)</span></label>
            <textarea id="f-env" class={textareaCls + " h-20 font-mono text-[11.5px]"} spellcheck={false} placeholder="LOG_LEVEL=info" value={env()} onInput={(e) => setEnv(e.currentTarget.value)}/>
          </div>
          <div>
            <label class={labelCls} for="f-mount">PersistentVolumeClaim</label>
            <div class="grid grid-cols-2 gap-3">
              <select id="f-mount" class={selectCls} value={mountClaim()} onChange={(e) => {
            const v = e.currentTarget.value;
            setMountClaim(v);
            if (v && (!mountPath() || mountPath() === "/data"))
                setMountPath(v === "web-content" ? "/data" : "/mnt/" + v);
        }}>
                <option value="">— none —</option>
                <For each={volumes()}>{(v) => <option value={v.name}>{v.name} · {v.capacity}</option>}</For>
              </select>
              <input class={inputCls + " font-mono"} placeholder="/data" aria-label="Mount path inside container" value={mountPath()} onInput={(e) => setMountPath(e.currentTarget.value)}/>
            </div>
            <p class="mt-1 text-[10.5px] text-muted-foreground">The claim is mounted as a volume in every pod; files persist in IndexedDB.</p>
          </div>
          <Show when={image() === "custom"}>
            <div>
              <label class={labelCls} for="f-code">server.js</label>
              <textarea id="f-code" class={textareaCls + " h-36 font-mono text-[11.5px]"} spellcheck={false} value={code()} onInput={(e) => setCode(e.currentTarget.value)}/>
              <p class="mt-1 text-[10.5px] text-muted-foreground">Runs with <span class="font-mono">node server.js</span>. Read <span class="font-mono">process.env.PORT</span> and listen on it.</p>
            </div>
          </Show>
        </div>
        <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
          <span class="text-[10.5px] text-muted-foreground">Reconciled by the local controller</span>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
            <Button type="submit" size="sm"><Play class="size-3.5"/>Create</Button>
          </div>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- Service ---------------- */
function ServiceModal() {
    const deps = S.deployments;
    const initDep = (modal()?.depId && deps.find((d) => d.id === modal().depId)) || deps[0];
    const [name, setName] = createSignal(initDep ? initDep.name : "");
    const [depId, setDepId] = createSignal(initDep ? initDep.id : "");
    const [ns, setNs] = createSignal(initDep ? initDep.ns : S.ns);
    const [port, setPort] = createSignal("80");
    const [targetPort, setTargetPort] = createSignal(initDep ? String(initDep.port) : "3000");
    const [type, setType] = createSignal("ClusterIP");
    function onDep(id) {
        setDepId(id);
        const d = S.deployments.find((x) => x.id === id);
        if (d) {
            setTargetPort(String(d.port));
            setNs(d.ns);
        }
    }
    function submit(e) {
        e.preventDefault();
        if (createService({ name: name(), ns: ns(), depId: depId(), port: port(), targetPort: targetPort(), type: type() }))
            closeModal();
    }
    if (!deps.length) {
        return (<ModalFrame title="Create service" sub="Give a deployment a stable name and port.">
        <div class="px-5 py-5 text-[12.5px] text-muted-foreground">Create a deployment first — a service needs something to route to.</div>
        <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button variant="outline" size="sm" onClick={closeModal}>Close</Button>
          <Button size="sm" onClick={() => { closeModal(); import("@/lib/ui").then((m) => m.openModal("deploy")); }}>New deployment</Button>
        </div>
      </ModalFrame>);
    }
    return (<ModalFrame title="Create service" sub="Give a deployment a stable name and port.">
      <form onSubmit={submit}>
        <div class="space-y-3 px-5 py-4">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="s-name">Name</label>
              <input id="s-name" class={inputCls} placeholder="web" value={name()} onInput={(e) => setName(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="s-ns">Namespace</label>
              <select id="s-ns" class={selectCls} value={ns()} onChange={(e) => setNs(e.currentTarget.value)}>
                <For each={S.namespaces}>{(n) => <option value={n}>{n}</option>}</For>
              </select>
            </div>
          </div>
          <div>
            <label class={labelCls} for="s-dep">Routes to</label>
            <select id="s-dep" class={selectCls} value={depId()} onChange={(e) => onDep(e.currentTarget.value)}>
              <For each={deps}>{(d) => <option value={d.id}>{d.ns}/{d.name}</option>}</For>
            </select>
          </div>
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class={labelCls} for="s-port">Service port</label>
              <input id="s-port" type="number" class={inputCls} value={port()} onInput={(e) => setPort(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="s-target">Target port</label>
              <input id="s-target" type="number" class={inputCls} value={targetPort()} onInput={(e) => setTargetPort(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="s-type">Type</label>
              <select id="s-type" class={selectCls} value={type()} onChange={(e) => setType(e.currentTarget.value)}>
                <option>ClusterIP</option>
                <option>NodePort</option>
                <option>LoadBalancer</option>
              </select>
            </div>
          </div>
        </div>
        <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
          <HelpPopover title="Service routing" label="About service routing" placement="top">
            Containers reach it at <span class="font-mono text-foreground/90">{ns()}/{name() || "…"}</span> through the mesh. Endpoints are recomputed as pods come and go.
          </HelpPopover>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
            <Button type="submit" size="sm">Create service</Button>
          </div>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- Apply YAML ---------------- */
function YamlModal() {
    const [text, setText] = createSignal(defaultDeployYaml(S.ns));
    const [report, setReport] = createSignal(null);
    const [busy, setBusy] = createSignal(false);
    async function submit(e) {
        e.preventDefault();
        if (busy())
            return;
        setBusy(true);
        const r = { messages: [], results: [] };
        try {
            const ok = await applyYaml(text(), r);
            setReport({ messages: r.messages.slice(), results: r.results.slice() });
            if (ok && !r.messages.some((m) => m.kind === "err")) {
                S.ui.yamlTarget = null;
                closeModal();
                toast("Manifest applied", "ok");
            }
        }
        finally {
            setBusy(false);
        }
    }
    return (<ModalFrame title="Apply YAML" sub="Deployment, Service, PersistentVolumeClaim and StorageClass documents." wide>
      <form onSubmit={submit}>
        <div class="space-y-2 px-5 py-3">
          <textarea spellcheck={false} aria-label="YAML manifest to apply" class="h-[46vh] w-full resize-y rounded-md border border-input bg-background/70 p-3 font-mono text-[11.5px] leading-relaxed text-foreground/90 shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40" value={text()} onInput={(e) => setText(e.currentTarget.value)}/>
          <Show when={report()}>
            <div class="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border bg-background/60 p-2.5 font-mono text-[11px] thin-scroll">
              <For each={report().results}>
                {(r) => (<div class="flex items-center gap-2 text-emerald-300">
                    <Check class="size-3"/>
                    <span class="text-muted-foreground">{r.kind}</span>
                    <span class="text-foreground/90">{r.name}</span>
                    <span class="text-muted-foreground">{r.action}</span>
                  </div>)}
              </For>
              <For each={report().messages}>
                {(m) => (<div class={"flex items-start gap-2 " + (m.kind === "err" ? "text-red-300" : m.kind === "warn" ? "text-amber-300" : "text-emerald-300")}>
                    {m.kind === "err" ? <X class="mt-0.5 size-3 shrink-0"/> : <Check class="mt-0.5 size-3 shrink-0"/>}
                    <span>{m.msg}</span>
                  </div>)}
              </For>
            </div>
          </Show>
        </div>
        <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
          <span class="text-[10.5px] text-muted-foreground">Apply order: PVC → Deployment → Service → StorageClass</span>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
            <Button type="submit" size="sm" disabled={busy()}><Upload class="size-3.5"/>{busy() ? "Applying…" : "Apply"}</Button>
          </div>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- Confirm ---------------- */
function ConfirmModal(props) {
    return (<ModalFrame title={props.m.title || "Are you sure?"} sub={props.m.sub || ""}>
      <div class="px-5 py-4 text-[12.5px] leading-relaxed text-muted-foreground">{props.m.body || ""}</div>
      <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Button variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
        <Button variant={props.m.danger === false ? "default" : "destructive"} size="sm" onClick={() => {
            const fn = props.m.onConfirm;
            closeModal();
            if (typeof fn === "function")
                fn();
        }}>
          {props.m.confirmLabel || "Delete"}
        </Button>
      </div>
    </ModalFrame>);
}
/* ---------------- Volume ---------------- */
function VolumeModal() {
    const [name, setName] = createSignal("");
    const [ns, setNs] = createSignal(S.ns);
    const [capacity, setCapacity] = createSignal("1Gi");
    const def = S.storageClasses.find((sc) => sc.isDefault);
    const [sc, setSc] = createSignal(def ? def.name : S.storageClasses[0] ? S.storageClasses[0].name : "local-path");
    const [accessMode, setAccessMode] = createSignal("ReadWriteOnce");
    function submit(e) {
        e.preventDefault();
        const v = createVolume({ name: name(), ns: ns(), capacity: capacity(), storageClass: sc(), accessModes: [accessMode()] });
        if (v) {
            closeModal();
            toast("PersistentVolumeClaim " + v.name + " bound", "ok");
        }
    }
    return (<ModalFrame title="Create PersistentVolumeClaim" sub="A claim provisions a PersistentVolume backed by IndexedDB storage.">
      <form onSubmit={submit}>
        <div class="space-y-3 px-5 py-4">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="v-name">Name</label>
              <input id="v-name" class={inputCls} placeholder="uploads" value={name()} onInput={(e) => setName(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="v-ns">Namespace</label>
              <select id="v-ns" class={selectCls} value={ns()} onChange={(e) => setNs(e.currentTarget.value)}>
                <For each={S.namespaces}>{(n) => <option value={n}>{n}</option>}</For>
              </select>
            </div>
          </div>
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class={labelCls} for="v-cap">Capacity</label>
              <input id="v-cap" class={inputCls + " font-mono"} placeholder="1Gi" value={capacity()} onInput={(e) => setCapacity(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="v-sc">StorageClass</label>
              <select id="v-sc" class={selectCls} value={sc()} onChange={(e) => setSc(e.currentTarget.value)}>
                <For each={S.storageClasses}>{(s) => <option value={s.name}>{s.name}{s.isDefault ? " (default)" : ""}</option>}</For>
              </select>
            </div>
            <div>
              <label class={labelCls} for="v-am">Access mode</label>
              <select id="v-am" class={selectCls} value={accessMode()} onChange={(e) => setAccessMode(e.currentTarget.value)}>
                <option value="ReadWriteOnce">ReadWriteOnce</option>
                <option value="ReadWriteMany">ReadWriteMany</option>
                <option value="ReadOnlyMany">ReadOnlyMany</option>
                <option value="ReadWriteOncePod">ReadWriteOncePod</option>
              </select>
            </div>
          </div>
        </div>
        <div class="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
          <HelpPopover title="PersistentVolumeClaim" label="About claims" placement="top">
            The claim binds to a provisioned PersistentVolume, and its files become available at <span class="font-mono text-foreground/90">/volumes/{ns()}/{name() || "<name>"}/</span> in the terminal and in the volume browser.
          </HelpPopover>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
            <Button type="submit" size="sm">Create claim</Button>
          </div>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- StorageClass ---------------- */
function StorageClassModal() {
    const [name, setName] = createSignal("");
    const [provisioner, setProvisioner] = createSignal("rancher.io/local-path");
    const [reclaimPolicy, setReclaimPolicy] = createSignal("Delete");
    const [bindingMode, setBindingMode] = createSignal("WaitForFirstConsumer");
    const [expansion, setExpansion] = createSignal(true);
    const [isDefault, setIsDefault] = createSignal(false);
    function submit(e) {
        e.preventDefault();
        const sc = createStorageClass({
            name: name(), provisioner: provisioner(), reclaimPolicy: reclaimPolicy(),
            volumeBindingMode: bindingMode(), allowVolumeExpansion: expansion(), isDefault: isDefault(),
        });
        if (sc)
            closeModal();
    }
    return (<ModalFrame title="Create StorageClass" sub="StorageClasses describe how PersistentVolumes are provisioned.">
      <form onSubmit={submit}>
        <div class="space-y-3 px-5 py-4">
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="sc-name">Name</label>
              <input id="sc-name" class={inputCls} placeholder="fast-nvme" value={name()} onInput={(e) => setName(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="sc-prov">Provisioner</label>
              <input id="sc-prov" class={inputCls + " font-mono"} value={provisioner()} onInput={(e) => setProvisioner(e.currentTarget.value)}/>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class={labelCls} for="sc-reclaim">Reclaim policy</label>
              <select id="sc-reclaim" class={selectCls} value={reclaimPolicy()} onChange={(e) => setReclaimPolicy(e.currentTarget.value)}>
                <option>Delete</option>
                <option>Retain</option>
              </select>
            </div>
            <div>
              <label class={labelCls} for="sc-bind">Volume binding mode</label>
              <select id="sc-bind" class={selectCls} value={bindingMode()} onChange={(e) => setBindingMode(e.currentTarget.value)}>
                <option>WaitForFirstConsumer</option>
                <option>Immediate</option>
              </select>
            </div>
          </div>
          <div class="flex items-center justify-between rounded-md border border-border bg-secondary/30 px-3 py-2">
            <div>
              <div class="text-[12px] text-foreground">Allow volume expansion</div>
              <div class="text-[10.5px] text-muted-foreground">Claims can request a larger capacity later</div>
            </div>
            <Switch checked={expansion()} onChange={setExpansion}><Switch.Control><Switch.Thumb /></Switch.Control></Switch>
          </div>
          <div class="flex items-center justify-between rounded-md border border-border bg-secondary/30 px-3 py-2">
            <div>
              <div class="text-[12px] text-foreground">Default storage class</div>
              <div class="text-[10.5px] text-muted-foreground">Used when a claim does not name a StorageClass</div>
            </div>
            <Switch checked={isDefault()} onChange={setIsDefault}><Switch.Control><Switch.Thumb /></Switch.Control></Switch>
          </div>
        </div>
        <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
          <Button type="submit" size="sm">Create StorageClass</Button>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- Node ---------------- */
function NodeModal() {
    const [name, setName] = createSignal("");
    const [cpuCores, setCpu] = createSignal("8");
    const [memGi, setMem] = createSignal("32");
    const [storageGi, setStorage] = createSignal("512");
    const [gpuCount, setGpuCount] = createSignal("0");
    const [gpuModel, setGpuModel] = createSignal("NVIDIA A10G");
    const [internalIP, setIp] = createSignal("");
    const [os, setOs] = createSignal("linux");
    const [arch, setArch] = createSignal("amd64");
    const [zone, setZone] = createSignal("us-east-1d");
    const [storageType, setStorageType] = createSignal("nvme");
    function submit(e) {
        e.preventDefault();
        const node = createNode({
            name: name(), cpuCores: cpuCores(), memGi: memGi(), storageGi: storageGi(),
            gpuCount: gpuCount(), gpuModel: gpuModel(), internalIP: internalIP(), os: os(),
            arch: arch(), zone: zone(), storageType: storageType(),
        });
        if (node)
            closeModal();
    }
    const nextIp = () => {
        const maxNet = Math.max(0, ...S.nodes.map((n) => n.podNet || 0));
        return "10.42.0." + (30 + maxNet);
    };
    return (<ModalFrame title="Add node" sub="Register a node with hardware capability labels. The scheduler places pods by CPU, memory, GPU and pod capacity." wide>
      <form onSubmit={submit}>
        <div class="max-h-[68vh] space-y-3 overflow-y-auto px-5 py-4 thin-scroll">
          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class={labelCls} for="n-name">Hostname</label>
              <input id="n-name" class={inputCls + " font-mono"} placeholder="lens-worker-2" value={name()} onInput={(e) => setName(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-ip">Internal IP</label>
              <input id="n-ip" class={inputCls + " font-mono"} placeholder={nextIp()} value={internalIP()} onInput={(e) => setIp(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-zone">Zone</label>
              <input id="n-zone" class={inputCls + " font-mono"} value={zone()} onInput={(e) => setZone(e.currentTarget.value)}/>
            </div>
          </div>
          <div class="grid grid-cols-4 gap-3">
            <div>
              <label class={labelCls} for="n-cpu">CPU cores</label>
              <input id="n-cpu" type="number" min="1" class={inputCls} value={cpuCores()} onInput={(e) => setCpu(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-mem">Memory (GiB)</label>
              <input id="n-mem" type="number" min="1" class={inputCls} value={memGi()} onInput={(e) => setMem(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-stor">Storage (GiB)</label>
              <input id="n-stor" type="number" min="1" class={inputCls} value={storageGi()} onInput={(e) => setStorage(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-stype">Storage type</label>
              <select id="n-stype" class={selectCls} value={storageType()} onChange={(e) => setStorageType(e.currentTarget.value)}>
                <option value="nvme">nvme</option>
                <option value="ssd">ssd</option>
                <option value="hdd">hdd</option>
                <option value="network">network</option>
              </select>
            </div>
          </div>
          <div class="grid grid-cols-4 gap-3">
            <div>
              <label class={labelCls} for="n-gpu">GPUs</label>
              <input id="n-gpu" type="number" min="0" class={inputCls} value={gpuCount()} onInput={(e) => setGpuCount(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-gpum">GPU model</label>
              <input id="n-gpum" class={inputCls} disabled={!(parseInt(gpuCount(), 10) > 0)} value={gpuModel()} onInput={(e) => setGpuModel(e.currentTarget.value)}/>
            </div>
            <div>
              <label class={labelCls} for="n-os">OS</label>
              <select id="n-os" class={selectCls} value={os()} onChange={(e) => setOs(e.currentTarget.value)}>
                <option value="linux">linux</option>
                <option value="windows">windows</option>
              </select>
            </div>
            <div>
              <label class={labelCls} for="n-arch">Arch</label>
              <select id="n-arch" class={selectCls} value={arch()} onChange={(e) => setArch(e.currentTarget.value)}>
                <option value="amd64">amd64</option>
                <option value="arm64">arm64</option>
              </select>
            </div>
          </div>
          <div class="px-2">
            <HelpPopover title="Auto-generated labels" label="About node labels" width="w-[min(380px,calc(100vw-24px))]">
              <div class="font-mono text-[10.5px] break-words">
                kubernetes.io/hostname, kubernetes.io/os={os()}, kubernetes.io/arch={arch()}, topology.kubernetes.io/zone={zone()},
                lenslite.io/ram-gb={memGi()}, lenslite.io/storage-gb={storageGi()}, lenslite.io/storage-type={storageType()}
                {parseInt(gpuCount(), 10) > 0 ? ", nvidia.com/gpu.present=true, nvidia.com/gpu.count=" + gpuCount() + ", nvidia.com/gpu.product=" + gpuModel() : ", lenslite.io/gpu=false"}
              </div>
            </HelpPopover>
          </div>
        </div>
        <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
          <Button type="button" variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
          <Button type="submit" size="sm">Join node</Button>
        </div>
      </form>
    </ModalFrame>);
}
/* ---------------- Volume file editor ---------------- */
function FileModal(props) {
    const [content, setContent] = createSignal(props.m.content ?? "");
    const save = () => {
        volWrite(props.m.ns, props.m.name, props.m.path, content());
        toast("Saved " + props.m.path + " to " + props.m.name, "ok");
        closeModal();
    };
    return (<ModalFrame title={(props.m.isNew ? "New file" : "Edit file") + " · " + props.m.path} sub={props.m.ns + " / " + props.m.name + " · backed by IndexedDB"} wide>
      <div class="px-5 py-3">
        <textarea spellcheck={false} aria-label="Volume file contents" class="h-[52vh] w-full resize-y rounded-md border border-input bg-background/70 p-3 font-mono text-[11.5px] leading-relaxed text-foreground/90 shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40" value={content()} onInput={(e) => setContent(e.currentTarget.value)}/>
        <div class="mt-1.5 flex justify-between text-[10.5px] text-muted-foreground">
          <span>{content().length} bytes · {content().split("\n").length} lines</span>
          <span>Mounted in pods as a regular volume file</span>
        </div>
      </div>
      <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
        <Button variant="outline" size="sm" onClick={closeModal}>Cancel</Button>
        <Button size="sm" onClick={save}>Save file</Button>
      </div>
    </ModalFrame>);
}
export function Dialogs() {
    const m = () => modal();
    return (<Dialog open={!!m()} onOpenChange={(open) => { if (!open)
        closeModal(); }}>
      <Show when={m()}>
        {(cur) => {
            const type = () => cur().type;
            return (<>
              <Show when={type() === "deploy"}><DeployModal /></Show>
              <Show when={type() === "service"}><ServiceModal /></Show>
              <Show when={type() === "yaml"}><YamlModal /></Show>
              <Show when={type() === "confirm"}><ConfirmModal m={cur()}/></Show>
              <Show when={type() === "volume"}><VolumeModal /></Show>
              <Show when={type() === "storageclass"}><StorageClassModal /></Show>
              <Show when={type() === "node"}><NodeModal /></Show>
              <Show when={type() === "file"}><FileModal m={cur()}/></Show>
            </>);
        }}
      </Show>
    </Dialog>);
}
