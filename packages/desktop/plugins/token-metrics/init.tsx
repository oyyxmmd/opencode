import plugin from "@opencode/plugin";
const UI = require("@opencode/ui");

interface TodoItem {
  content: string;
  status: string;
}

const TODO_RE = /"todos"\s*:\s*(\[[\s\S]*?\])\s*[,}]/;

function normalizeTodos(arr: any[]): TodoItem[] {
  return arr
    .filter((x) => x && typeof x === "object" && typeof x.content === "string")
    .map((x) => ({ content: String(x.content), status: String(x.status || "pending") }));
}

function parseTodosFromInput(input: any): TodoItem[] | null {
  if (input == null) return null;
  const sources: any[] = [];
  if (typeof input === "string") sources.push(input);
  else if (typeof input === "object") {
    if (Array.isArray(input.todos)) return normalizeTodos(input.todos);
    if (typeof input.code === "string") sources.push(input.code);
    if (typeof input.input === "string") sources.push(input.input);
    if (input.input && typeof input.input === "object" && Array.isArray(input.input.todos)) {
      return normalizeTodos(input.input.todos);
    }
    sources.push(JSON.stringify(input));
  }
  for (const s of sources) {
    const m = String(s).match(TODO_RE);
    if (m) {
      try {
        const arr = JSON.parse(m[1]);
        if (Array.isArray(arr)) return normalizeTodos(arr);
      } catch {}
    }
  }
  return null;
}

function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(Math.round(n));
}

function messageList(res: any): any[] {
  const body = res?.json ?? res?.data ?? res;
  const data = Array.isArray(body) ? body : body?.data;
  return Array.isArray(data) ? data.slice().reverse() : [];
}

function extractPlan(messages: any[]): TodoItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.type !== "assistant" || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const c = m.content[j];
      if (!c || c.type !== "tool" || c.name !== "todowrite") continue;
      const todos = parseTodosFromInput(c.state?.input ?? c.state ?? c);
      if (todos) return todos;
    }
  }
  return [];
}

function pill(label: string, value: string, color: Color, tip?: string): UiNode {
  return (
    <row gap={4} align="center" px={6} py={2} radius={4} fill="surface-1" help={tip}>
      <text size={11} color="text-faint">
        {label}
      </text>
      <text size={11} weight="semibold" color={color} tabular>
        {value}
      </text>
    </row>
  );
}

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Terminal = ctx.GetService("Terminal");
  const Layout = ctx.GetService("Layout");
  const Process = ctx.GetService("Process");
  const Workspace = ctx.GetService("Workspace");
  const Toast = ctx.GetService("Toast");
  const Store = ctx.GetService("Store");
  const Popover = ctx.GetService("Popover");
  const Dialog = ctx.GetService("Dialog");
  const Images = ctx.GetService("Images");
  const editorDefault = Store.Value<string>("editorDefault", "");
  const customEditors = Store.Value<string[]>("customEditors", []);
  const changed = ctx.CreateSignal();
  let planCollapsed = false;

  // Latest message list per session, fetched for the plan/todo panel.
  // Throttled: at most one fetch per 700ms per session while messages keep changing.
  const PLAN_FETCH_MIN_MS = 700;
  const sessionData = new Map<string, { key: string; messages: any[]; fetchedAt: number }>();
  const inFlight = new Set<string>();
  const retryTimer = new Map<string, number>();

  function ensureMessages(sid: string | undefined): { key: string; messages: any[] } {
    if (!sid) return { key: "", messages: [] };
    const session = Sessions.Get(sid);
    const version = session?.messagesVersion ?? session?.version ?? 0;
    const key = `${sid}:${version}`;
    const hit = sessionData.get(sid);
    if (hit && hit.key === key) return { key, messages: hit.messages };
    if (inFlight.has(sid)) return hit ? { key, messages: hit.messages } : { key, messages: [] };
    const now = Date.now();
    const since = now - (hit?.fetchedAt ?? 0);
    if (hit && since < PLAN_FETCH_MIN_MS) {
      if (!retryTimer.has(sid)) {
        const timer = setTimeout(() => {
          retryTimer.delete(sid);
          changed.Fire();
        }, PLAN_FETCH_MIN_MS - since);
        retryTimer.set(sid, timer);
        task.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            retryTimer.delete(sid);
          },
          { once: true }
        );
      }
      return { key, messages: hit.messages };
    }
    inFlight.add(sid);
    task.spawn(async () => {
      try {
        const res: any = await Server.RequestAsync<any>(
          "GET",
          `/api/session/${encodeURIComponent(sid)}/message?limit=200`,
          null,
          { timeout: 8 }
        );
        let messages = res?.ok ? messageList(res) : [];
        if (res?.ok && messages.length === 0 && typeof res?.text === "string" && res.text.length > 0) {
          try {
            messages = messageList({ json: JSON.parse(res.text) });
          } catch {}
        }
        sessionData.set(sid, { key, messages, fetchedAt: Date.now() });
      } catch {
        sessionData.set(sid, { key, messages: hit?.messages ?? [], fetchedAt: Date.now() });
      } finally {
        inFlight.delete(sid);
        changed.Fire();
      }
    });
    return hit ? { key, messages: hit.messages } : { key, messages: [] };
  }

  function planProgress(todos: TodoItem[]) {
    const done = todos.filter((t) => t.status === "completed" || t.status === "cancelled").length;
    const current = todos.find((t) => t.status === "in_progress") || null;
    return { done, total: todos.length, current };
  }

  // ---- Footer slot: TTFT / token / cache metrics ----
  ctx.AddSlot({
    id: "metrics",
    at: "session.message.footer",
    render: (view, props: any) => {
      const input = (props.inputTokens || 0) + (props.cacheReadTokens || 0) + (props.cacheWriteTokens || 0);
      const output = props.outputTokens || 0;
      const cacheRead = props.cacheReadTokens || 0;
      const hit = input > 0 ? (cacheRead / input) * 100 : 0;
      const ttftMs = typeof props.ttftMs === "number" ? props.ttftMs : null;
      const ttftLabel = ttftMs == null ? "--" : ttftMs < 1000 ? `${ttftMs}ms` : `${(ttftMs / 1000).toFixed(1)}s`;
      return view.Memo(
        `metrics-${props.messageId}`,
        `${changed.Version()}:${input}:${output}:${hit.toFixed(1)}:${ttftLabel}`,
        () => (
          <row gap={6} align="center" mt={2} wrap>
            {pill("TTFT", ttftLabel, ttftLabel === "--" ? "text-faint" : "text-weak", "Time to first token")}
            {pill("输入", fmtTok(input), "text-weak")}
            {pill("输出", fmtTok(output), "text-weak")}
            {pill("缓存命中", `${hit.toFixed(1)}%`, hit >= 50 ? "status-success" : hit > 0 ? "status-warning" : "text-faint")}
          </row>
        )
      );
    },
  });

  // ---- Top-right plan progress (session.header slot) ----
  ctx.AddSlot({
    id: "plan",
    at: "session.header",
    render: (view, props) => {
      if (!props.active || props.compact) return null;
      const data = ensureMessages(props.sessionId);
      const todos = extractPlan(data.messages);
      const { done, total, current } = planProgress(todos);
      if (total === 0) return null;
      const pct = Math.round((done / total) * 100);
      return view.Memo(`plan-${props.sessionId}`, `${changed.Version()}:${planCollapsed}:${data.key}:${todos.length}:${done}:${current?.content ?? ""}`, () => (
        planCollapsed ? (
          <row
            key="plan-collapsed"
            role="button"
            label="展开计划进度"
            gap={5}
            align="center"
            px={8}
            py={3}
            radius={8}
            fill="surface-1"
            border="border-weak"
            borderWidth={1}
            hover="surface-hover"
            onPress={() => {
              planCollapsed = false;
              changed.Fire();
            }}
          >
            <text size={11} weight="semibold" color="text-weak">
              计划 {done}/{total}
            </text>
            <text size={11} weight="semibold" color={pct === 100 ? "status-success" : "text-interactive"}>
              {pct}%
            </text>
            <icon size={12} color="icon-weak">
              outline-chevron-down
            </icon>
          </row>
        ) : (
        <col gap={3} px={8} py={5} radius={8} fill="surface-1" border="border-weak" borderWidth={1}>
          <row gap={6} align="center">
            <text size={11} weight="semibold" color="text-weak">
              计划进度
            </text>
            <text size={11} color="text-faint">
              {done}/{total}
            </text>
            <text size={11} weight="semibold" color={pct === 100 ? "status-success" : "text-interactive"}>
              {pct}%
            </text>
            <row
              key="plan-collapse"
              role="button"
              label="收起计划进度"
              px={4}
              py={2}
              radius={4}
              hover="surface-hover"
              onPress={() => {
                planCollapsed = true;
                changed.Fire();
              }}
            >
              <icon size={12} color="icon-weak">
                outline-chevron-down
              </icon>
            </row>
          </row>
          {current ? (
            <text size={11} color="text-muted" truncate>
              ▸ {current.content}
            </text>
          ) : null}
          <col gap={1} maxH={260} scrollY w="full">
            {todos.map((t, i) => (
              <text
                key={`todo-${i}`}
                size={11}
                color={
                  t.status === "completed"
                    ? "status-success"
                    : t.status === "in_progress"
                      ? "text-interactive"
                      : "text-faint"
                }
                truncate
              >
                {t.status === "completed" ? "✓ " : t.status === "in_progress" ? "◐ " : "○ "}
                {t.content}
              </text>
            ))}
          </col>
        </col>
        )
      ));
    },
  });

  // ---- Top-right toolbar: terminal, open-in editor dropdown, project actions ----
  ctx.AddSlot({
    id: "terminal-btn",
    at: "session.header",
    render: (view, props) => {
      if (!props.active) return null;
      const apps = allEditorApps();
      const editor = preferredEditor(apps);
      return (
        <row gap={2} align="center">
          <row
            role="button"
            label="打开/收起当前项目终端"
            help="打开/收起当前项目终端"
            helpSide="bottom"
            gap={5}
            align="center"
            px={8}
            py={3}
            radius={6}
            hover="surface-hover"
            onPress={() => {
              if (Terminal.Available()) {
                Terminal.Toggle();
              }
            }}
          >
            <icon size={18} color="icon-base">
              terminal
            </icon>
          </row>
          <row
            role="button"
            label="在编辑器中打开项目目录"
            help="在编辑器中打开项目目录"
            helpSide="bottom"
            gap={4}
            align="center"
            px={6}
            py={3}
            radius={6}
            hover="surface-hover"
            onPress={() => {
              if (editor) openProjectDirIn(editor, props.sessionId);
              else if (apps.length === 1) openProjectDirIn(apps[0], props.sessionId);
            }}
          >
            {editor?.icon ? (
              <UI.image src={Images.Load(editor.icon, { maxSize: 32 })} w={20} h={20} fit="contain" radius={4} />
            ) : (
              <icon size={18} color="icon-base">
                code
              </icon>
            )}
            <row
              key="editor-dropdown"
              role="button"
              label="选择编辑器"
              help="选择编辑器"
              helpSide="bottom"
              w={22}
              h={22}
              center
              radius={4}
              hover="surface-hover"
              onPress={() => {
                Popover.Toggle({
                  id: "editor-menu",
                  anchorKey: "editor-dropdown",
                  side: "bottom",
                  align: "end",
                  gap: 4,
                  data: { sid: props.sessionId },
                });
              }}
            >
              <icon size={14} color="icon-base">
                chevron-down
              </icon>
            </row>
          </row>
          <row
            role="button"
            label="项目动作：构建 / 打包 / 启动 / 停止 / 重启"
            help="项目动作：构建 / 打包 / 启动 / 停止 / 重启"
            helpSide="bottom"
            gap={5}
            align="center"
            px={8}
            py={3}
            radius={6}
            hover="surface-hover"
            onPress={() => {
              Layout.OpenPanel("project-actions");
            }}
          >
            <icon size={18} color="icon-base">
              outline-sliders
            </icon>
          </row>
        </row>
      );
    },
  });

  // ---- Multi-folder Git changes ----
  interface GitFile {
    file: string;
    status: string;
    additions: number;
    deletions: number;
  }
  interface GitFolder {
    dir: string;
    name: string;
    files: GitFile[];
    error: string;
  }
  const gitCache = new Map<string, { key: string; folders: GitFolder[]; total: number }>();
  let gitInFlight = false;

  function projectDirs(): string[] {
    const dirs = new Set<string>();
    const routed = Sessions.Routed();
    if (routed?.directory) dirs.add(routed.directory);
    try {
      for (const s of Sessions.List({ server: "*" })) {
        if (s && typeof s.directory === "string" && s.directory !== "") dirs.add(s.directory);
      }
    } catch {}
    return Array.from(dirs).slice(0, 12);
  }

  function dirName(dir: string): string {
    const parts = dir.split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : dir;
  }

  function gitResponseFiles(res: any): GitFile[] {
    let body = res?.json;
    if (!body && typeof res?.text === "string" && res.text.length > 0) {
      try {
        body = JSON.parse(res.text);
      } catch {}
    }
    const list = Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(list)) return [];
    return list
      .filter((f: any) => f && typeof f.file === "string")
      .map((f: any) => ({
        file: String(f.file),
        status: String(f.status || "modified"),
        additions: Number(f.additions || 0),
        deletions: Number(f.deletions || 0),
      }));
  }

  function ensureGitChanges(): { key: string; folders: GitFolder[]; total: number } {
    const dirs = projectDirs();
    const key = dirs.join("|");
    const hit = gitCache.get("all");
    if (hit && hit.key === key) return hit;
    if (gitInFlight) return hit ?? { key, folders: [], total: 0 };
    gitInFlight = true;
    task.spawn(async () => {
      const folders: GitFolder[] = [];
      for (const dir of dirs) {
        let files: GitFile[] = [];
        let error = "";
        try {
          const path = "/api/vcs/diff?mode=working&context=0&location%5Bdirectory%5D=" + encodeURIComponent(dir);
          const res: any = await Server.RequestAsync<any>("GET", path, null, { timeout: 8 });
          if (res?.ok) files = gitResponseFiles(res);
          else error = String(res?.error ?? "请求失败");
        } catch (e) {
          error = String(e);
        }
        folders.push({ dir, name: dirName(dir), files, error });
      }
      const total = folders.reduce((n, f) => n + f.files.length, 0);
      gitCache.set("all", { key, folders, total });
      gitInFlight = false;
      changed.Fire();
    });
    return hit ?? { key, folders: [], total: 0 };
  }

  function statusMark(status: string): string {
    if (status === "added") return "A";
    if (status === "deleted") return "D";
    if (status === "renamed") return "R";
    return "M";
  }

  ctx.AddPanel({
    id: "git-changes",
    title: "Git 变更",
    description: "多个项目文件夹的工作区变更",
    icon: "branch",
    order: 12,
    width: 460,
    tabTitle: () => {
      const data = gitCache.get("all");
      return data && data.total > 0 ? `Git 变更 (${data.total})` : "Git 变更";
    },
    render: (view, props) => {
      const data = ensureGitChanges();
      return view.Memo(
        "git-changes-panel",
        `${changed.Version()}:${data.key}:${data.total}:${data.folders.map((f) => f.name + f.files.length + f.error).join(",")}`,
        () => (
          <col key="git-changes" w="full" h="full" minW={0} fill="bg-base" gap={8} pad={12} scrollY>
            <row gap={8} align="center">
              <icon size={16} color="text-interactive">
                branch
              </icon>
              <text size={14} weight="semibold" color="text-strong">
                多项目 Git 变更
              </text>
              <text size={11} color="text-faint">
                {data.total} 个文件 · {data.folders.length} 个文件夹
              </text>
            </row>
            {data.folders.length === 0 ? (
              <text size={12} color="text-muted">
                还没有可读取的项目文件夹。
              </text>
            ) : null}
            {data.folders.map((folder) => (
              <col key={folder.dir} w="full" gap={4} pad={8} radius={8} fill="surface-1" border="border-weak" borderWidth={1}>
                <row gap={6} align="center">
                  <text size={12} weight="semibold" color="text-strong" truncate>
                    {folder.name}
                  </text>
                  <text size={11} color="text-faint" truncate>
                    {folder.dir}
                  </text>
                  <text size={11} color={folder.files.length > 0 ? "status-warning" : "text-faint"}>
                    {folder.files.length} 变更
                  </text>
                </row>
                {folder.error ? (
                  <text size={11} color="status-danger" truncate>
                    {folder.error}
                  </text>
                ) : null}
                {!folder.error && folder.files.length === 0 ? (
                  <text size={11} color="text-faint">
                    工作区干净
                  </text>
                ) : null}
                {folder.files.slice(0, 30).map((f, i) => (
                  <row key={`${folder.dir}-${i}`} gap={6} align="center">
                    <text size={11} weight="semibold" color={f.status === "deleted" ? "status-danger" : f.status === "added" ? "status-success" : "text-interactive"}>
                      {statusMark(f.status)}
                    </text>
                    <text size={11} color="text-base" grow={1} shrink truncate>
                      {f.file}
                    </text>
                    <text size={11} color="status-success" tabular>
                      +{f.additions}
                    </text>
                    <text size={11} color="status-danger" tabular>
                      -{f.deletions}
                    </text>
                  </row>
                ))}
                {folder.files.length > 30 ? (
                  <text size={11} color="text-faint">
                    … 另外 {folder.files.length - 30} 个文件
                  </text>
                ) : null}
              </col>
            ))}
          </col>
        )
      );
    },
  });


  interface LocalApp {
    name: string;
    path: string;
  }
  let localAppsCache: { at: number; apps: LocalApp[] } | null = null;
  async function listMacApps(): Promise<LocalApp[]> {
    if (localAppsCache && Date.now() - localAppsCache.at < 60_000) return localAppsCache.apps;
    const appDirs = ["/Applications", "/System/Applications", "/Applications/Utilities", "/System/Applications/Utilities", "$HOME/Applications"];
    const q = (v: string) => "'" + String(v).replace(/'/g, "'\\''") + "'";
    const cmd = appDirs.map((d) => `ls -1 ${q(d)} 2>/dev/null`).join("; ");
    const seen = new Map<string, LocalApp>();
    try {
      const res = await Process.RunAsync({
        program: "/bin/zsh",
        args: ["-lc", cmd],
        cwd: ".",
      } as any);
      for (const line of String(res?.stdout ?? "").split(/\r?\n/)) {
        const n = line.trim();
        if (!n.endsWith(".app")) continue;
        const name = n.slice(0, -4);
        if (name && !seen.has(name)) seen.set(name, { name, path: n });
      }
    } catch {}
    const apps = Array.from(seen.values()).sort((x, y) => x.name.localeCompare(y.name));
    localAppsCache = { at: Date.now(), apps };
    return apps;
  }

  function openInApps(): OpenInApp[] {
    try {
      const apps = Workspace.OpenInApps();
      return Array.isArray(apps) ? apps : [];
    } catch {
      return [];
    }
  }

  function preferredEditor(apps: OpenInApp[]): OpenInApp | null {
    if (apps.length === 0) return null;
    const saved = editorDefault.Get();
    if (saved) {
      const hit = apps.find((a) => a.id === saved || a.id === "custom:" + saved);
      if (hit) return hit;
    }
    return (
      apps.find((a) => /vscode|code|android studio|intellij|webstorm|cursor|sublime|zed/i.test(a.name + " " + a.id)) ||
      apps[0]
    );
  }

  function openProjectDir(appId: string, sid?: string): void {
    const session = sid ? Sessions.Get(sid) : Sessions.Routed();
    const dir = session?.directory || "";
    if (!dir) {
      Toast.Info("打开项目目录", "当前会话没有项目目录");
      return;
    }
    Workspace.OpenIn(appId, dir);
  }

  function editorAppRow(app: OpenInApp, selected: boolean, onPress: () => void, onSetDefault: () => void): UiNode {
    const btnLabel = selected ? app.name + " (default)" : "Set default: " + app.name;
    const btnHelp = selected ? "Default editor" : "Set as default";
    const btnKey = "editor-default-" + app.id;
    const starIcon = selected ? (
      <icon size={14} color="icon-base">
        check
      </icon>
    ) : (
      <icon size={13} color="icon-weaker">
        settings-gear
      </icon>
    );
    return (
      <row
        key={`editor-${app.id}`}
        role="button"
        label={app.name}
        w="full"
        h={30}
        pl={8}
        pr={2}
        gap={6}
        radius={5}
        align="center"
        hover="surface-hover"
        press="surface-press"
        onPress={onPress}
      >
        {app.icon ? (
          <UI.image src={Images.Load(app.icon, { maxSize: 32 })} w={18} h={18} fit="contain" radius={4} />
        ) : (
          <icon size={16} color="icon-weak">
            code
          </icon>
        )}
        <text size={13} color="text-chrome" grow={1} shrink truncate>
          {app.name}
        </text>
        <row
          key={btnKey}
          role="button"
          label={btnLabel}
          help={btnHelp}
          helpSide="left"
          w={24}
          h={24}
          center
          radius={4}
          hover="surface-hover"
          press="surface-press"
          onPress={onSetDefault}
        >
          {starIcon}
        </row>
      </row>
    );
  }

  function allEditorApps(): OpenInApp[] {
    const apps = openInApps();
    const out: OpenInApp[] = apps.slice();
    let customs: string[] = [];
    try {
      const v = customEditors.Get();
      if (Array.isArray(v)) customs = v.filter((x) => typeof x === "string" && x.trim() !== "");
    } catch {}
    for (const name of customs) {
      if (!out.some((a) => a.name === name || a.id === "custom:" + name)) {
        out.push({ id: "custom:" + name, name });
      }
    }
    return out;
  }

  function resolveAppId(apps: OpenInApp[], app: OpenInApp): { appId: string; custom: boolean } {
    if (app.id.startsWith("custom:")) {
      const name = app.id.slice("custom:".length);
      const real = apps.find((a) => a.name === name || a.id === name);
      if (real) return { appId: real.id, custom: false };
      return { appId: app.id, custom: true };
    }
    return { appId: app.id, custom: false };
  }

  function openProjectDirIn(app: OpenInApp, sid?: string): void {
    const session = sid ? Sessions.Get(sid) : Sessions.Routed();
    const dir = session?.directory || "";
    if (!dir) {
      Toast.Info("打开项目目录", "当前会话没有项目目录");
      return;
    }
    const apps = openInApps();
    const r = resolveAppId(apps, app);
    if (!r.custom) {
      Workspace.OpenIn(r.appId, dir);
      return;
    }
    // Custom editor name: open by the macOS application name with the folder.
    const customName = app.id.slice("custom:".length);
    const q = (s: string) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const spec = {
      program: "/bin/zsh",
      args: ["-lc", `open -a ${q(customName)} ${q(dir)}`],
      cwd: ".",
    } as any;
    task.spawn(async () => {
      try {
        const res = await Process.RunAsync(spec);
        if (!res.ok) {
          Toast.Error("打开项目目录", `无法用「${customName}」打开：${(res.stderr || res.error || "").slice(0, 160)}`);
        }
      } catch (e) {
        Toast.Error("打开项目目录", String(e));
      }
    });
  }

  // Local app list for the "添加自定义编辑器" picker.
  const pickerApps: { items: LocalApp[]; loading: boolean; filter: string; ready: boolean } = {
    items: [],
    loading: false,
    filter: "",
    ready: false,
  };
  const pickerFilterEditor = ctx.CreateEditor("");
  function ensurePickerApps(): void {
    if (pickerApps.loading || pickerApps.ready) return;
    pickerApps.loading = true;
    task.spawn(async () => {
      try {
        pickerApps.items = await listMacApps();
        pickerApps.ready = true;
      } finally {
        pickerApps.loading = false;
        changed.Fire();
      }
    });
  }

  ctx.AddDialog({
    id: "add-editor",
    title: "从应用列表添加编辑器",
    render: (view, props) => {
      const data = (props.data || {}) as { sid?: string };
      ensurePickerApps();
      const filter = pickerFilterEditor.Text().trim().toLowerCase();
      const available = pickerApps.items.filter((a) => {
        if (!filter) return true;
        return a.name.toLowerCase().includes(filter);
      });
      const registeredNames = new Set(allEditorApps().map((a) => a.name.toLowerCase()));
      return (
        <col gap={10} pad={16} w={380}>
          <text size={14} weight="semibold" color="text-strong">
            从应用列表添加编辑器
          </text>
          <text size={12} color="text-muted" wrap>
            从已安装的应用程序中选择一个作为自定义编辑器。
          </text>
          <UI.field
            key="add-editor-filter"
            editor={pickerFilterEditor}
            variant="default"
            dir="ltr"
            placeholder="筛选应用"
            label="筛选应用"
            w="full"
          />
          <col gap={1} w="full" maxH={240} scrollY pad={4} radius={8} fill="surface-1" border="border-weak" borderWidth={1}>
            {pickerApps.loading && pickerApps.items.length === 0 ? (
              <text size={12} color="text-muted" px={8} py={6}>
                正在读取应用列表…
              </text>
            ) : null}
            {!pickerApps.loading && available.length === 0 ? (
              <text size={12} color="text-faint" px={8} py={6}>
                没有匹配的应用
              </text>
            ) : null}
            {available.slice(0, 80).map((app) => (
              <row
                key={`pick-app-${app.path}`}
                role="button"
                label={app.name}
                w="full"
                h={30}
                pl={8}
                pr={8}
                gap={8}
                radius={5}
                align="center"
                hover="surface-hover"
                press="surface-press"
                onPress={() => {
                  Dialog.Close();
                  if (!app.name) return;
                  const cur = Array.isArray(customEditors.Get()) ? customEditors.Get().slice() : [];
                  if (!cur.includes(app.name)) {
                    cur.push(app.name);
                    customEditors.Set(cur);
                  }
                  Toast.Success("编辑器", `已添加 ${app.name}`);
                  changed.Fire();
                }}
              >
                <icon size={16} color="icon-weak">
                  window
                </icon>
                <text size={13} color="text-chrome" grow={1} shrink truncate>
                  {app.name}
                </text>
                {registeredNames.has(app.name.toLowerCase()) ? (
                  <text size={11} color="text-faint">
                    已添加
                  </text>
                ) : null}
              </row>
            ))}
          </col>
          <row gap={8} justify="end">
            <button
              key="add-editor-close"
              text="关闭"
              size="small"
              variant="ghost"
              onPress={() => {
                Dialog.Close();
              }}
            />
          </row>
        </col>
      );
    },
  });

  ctx.AddPopover({
    id: "editor-menu",
    title: "打开项目目录",
    render: (view, props) => {
      const apps = allEditorApps();
      const current = editorDefault.Get();
      const data = (props.data || {}) as { sid?: string };
      const items: UiNode[] = [];
      for (const app of apps) {
        const isDefault = current === app.id || current === app.id.replace(/^custom:/, "");
        items.push(
          editorAppRow(
            app,
            isDefault,
            () => {
              Popover.Close();
              openProjectDirIn(app, data.sid);
            },
            () => {
              const appsRaw = openInApps();
              const r = resolveAppId(appsRaw, app);
              editorDefault.Set(r.custom ? app.id.slice("custom:".length) : app.id);
              Toast.Info("默认编辑器", `已设为 ${app.name}`);
              changed.Fire();
            }
          )
        );
      }
      if (apps.length === 0) {
        items.push(
          <text key="editor-empty" size={12} color="text-faint" px={8} py={6}>
            没有找到可用的编辑器
          </text>
        );
      }
      items.push(<col key="editor-sep" w="full" h={1} my={4} fill="border-weak" />);
      items.push(
        <row
          key="editor-add"
          role="button"
          label="添加自定义编辑器"
          w="full"
          h={30}
          pl={8}
          pr={8}
          gap={8}
          radius={5}
          align="center"
          hover="surface-hover"
          press="surface-press"
          onPress={() => {
            pickerFilterEditor.SetText("");
            pickerApps.ready = false;
            pickerApps.items = [];
            Popover.Close();
            Dialog.Open("add-editor", { sid: data.sid });
          }}
        >
          <icon size={14} color="icon-weak">
            plus
          </icon>
          <text size={13} color="text-chrome" grow={1}>
            添加自定义编辑器…
          </text>
        </row>
      );
      return (
        <col
          key="editor-menu-popover"
          w={220}
          pad={4}
          radius={10}
          fill="bg-base"
          shadow="floating"
          gap={0}
        >
          {items}
        </col>
      );
    },
  });

  // ---- Project actions (multi-project build / package / start / stop / restart) ----
  interface ActionDef {
    command?: string;
    sequence?: string[];
    mode?: "once" | "background";
    cwd?: string;
    env?: Record<string, string>;
    timeout?: number;
  }
  interface ActionProject {
    name: string;
    dir: string;
    actions: Record<string, ActionDef>;
    auto?: boolean;
  }
  interface ActionsState {
    key: string;
    loading: boolean;
    projects: ActionProject[];
    errors: string[];
    root: string;
    configPath: string;
  }
  interface RunState {
    status: "running" | "success" | "failed" | "stopped";
    exitCode?: number;
    message?: string;
    startedAt?: number;
    logs: string[];
  }

  const actionsCache: { current: ActionsState | null } = { current: null };
  let actionsLoading = false;
  let actionsNonce = 0;
  const runStates = new Map<string, RunState>();
  const bgHandles = new Map<string, { project: string; action: string; handle: ProcessHandle }>();
  let actionsFireTimer: number | null = null;

  function scheduleActionsFire(): void {
    if (actionsFireTimer != null) return;
    actionsFireTimer = setTimeout(() => {
      actionsFireTimer = null;
      changed.Fire();
    }, 120) as unknown as number;
  }

  function joinRoot(root: string, rel: string | undefined): string {
    const d = rel == null ? "" : String(rel).trim();
    if (d === "" || d === ".") return root;
    if (d.startsWith("/")) return d;
    return root.replace(/\/+$/, "") + "/" + d.replace(/^\/+/, "");
  }

  function actionLabel(name: string): string {
    switch (name) {
      case "start": return "启动";
      case "stop": return "停止";
      case "restart": return "重启";
      case "build": return "构建";
      case "package": return "打包";
      case "install": return "安装";
      case "run": return "运行";
      case "dev": return "开发";
      case "serve": return "服务";
      case "test": return "测试";
      default: return name;
    }
  }

  // Known script names that start a long-running service (background).
  function guessMode(name: string, command?: string): "once" | "background" {
    const n = name.toLowerCase();
    const cmd = (command ?? "").toLowerCase();
    if (["build", "package", "install", "test", "lint", "typecheck", "check", "preview", "compile", "migrate", "seed", "watch", "format"].includes(n)) {
      return n === "watch" ? "background" : "once";
    }
    if (n === "start" || n === "dev" || n === "serve" || n === "run") return "background";
    if (n.startsWith("start:") || n.startsWith("dev:") || n.endsWith(":serve") || n.startsWith("serve:")) return "background";
    if (cmd.includes("--watch") || cmd.includes("dev server") || cmd.includes("vite") || cmd.includes("next dev") || cmd.includes("runserver") || cmd.includes("flask run") || cmd.includes("uvicorn") || cmd.includes("nodemon")) {
      return "background";
    }
    return "once";
  }

  function normalizeAction(raw: any, name: string): ActionDef | null {
    if (typeof raw === "string") return { command: raw, mode: guessMode(name, raw) };
    if (raw == null || typeof raw !== "object") return null;
    const def: ActionDef = {};
    if (Array.isArray(raw.sequence)) def.sequence = raw.sequence.map((s: any) => String(s));
    if (typeof raw.command === "string" && raw.command.trim() !== "") def.command = raw.command;
    if (raw.mode === "once" || raw.mode === "background") def.mode = raw.mode;
    else if (def.command) def.mode = guessMode(name, def.command);
    if (typeof raw.cwd === "string" && raw.cwd !== "") def.cwd = raw.cwd;
    if (raw.env && typeof raw.env === "object") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.env)) env[k] = String(v);
      if (Object.keys(env).length) def.env = env;
    }
    if (typeof raw.timeout === "number" && raw.timeout > 0) def.timeout = raw.timeout;
    if (!def.command && !def.sequence) return null;
    if (def.sequence && !def.mode) def.mode = "once";
    return def;
  }

  function parseActionsConfig(text: string): { projects: ActionProject[]; errors: string[] } {
    const errors: string[] = [];
    let cfg: any;
    try {
      cfg = JSON.parse(text);
    } catch (e) {
      return { projects: [], errors: ["actions.json 解析失败: " + String(e)] };
    }
    const rawProjects = Array.isArray(cfg?.projects) ? cfg.projects : [];
    if (!Array.isArray(cfg?.projects)) errors.push("缺少 projects 数组");
    const projects: ActionProject[] = [];
    rawProjects.forEach((raw: any, idx: number) => {
      if (raw == null || typeof raw !== "object") {
        errors.push(`projects[${idx}] 不是对象`);
        return;
      }
      const dir = typeof raw.dir === "string" && raw.dir.trim() !== "" ? raw.dir.trim() : ".";
      const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : dir === "." ? "项目" : dir;
      const actions: Record<string, ActionDef> = {};
      if (raw.actions == null || typeof raw.actions !== "object" || Array.isArray(raw.actions)) {
        errors.push(`${name}: actions 必须是对象`);
      } else {
        for (const [an, av] of Object.entries(raw.actions)) {
          const def = normalizeAction(av, an);
          if (!def) {
            errors.push(`${name}.actions.${an}: 需要 command 或 sequence`);
            continue;
          }
          actions[an] = def;
        }
      }
      if (actions.restart == null && actions.start != null) {
        const stopName = actions.stop != null ? "stop" : null;
        actions.restart = { sequence: stopName ? ["stop", "start"] : ["stop", "start"], mode: "once" };
      }
      projects.push({ name, dir, actions });
    });
    return { projects, errors };
  }

  async function packageManagerFor(dir: string): Promise<string> {
    for (const [file, pm] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"]] as const) {
      try {
        const st = await Workspace.StatAsync(dir === "." ? file : `${dir}/${file}`);
        if (st?.exists) return pm;
      } catch {}
    }
    return "npm";
  }

  async function discoverActions(root: string): Promise<ActionProject[]> {
    const projects: ActionProject[] = [];
    const skip = new Set(["node_modules", ".git", ".next", "dist", "build", "target", ".turbo", ".cache", "vendor", "__pycache__", ".venv", "venv", "env"]);
    async function addDir(dir: string, rootName: string): Promise<boolean> {
      const prefix = dir === "." ? "" : `${dir}/`;
      const actions: Record<string, ActionDef> = {};
      let found = false;
      // Detect the project type.
      let kind = "";
      let pm = "npm";
      try {
        const pkgRes = await Workspace.ReadFileAsync(`${prefix}package.json`);
        if (pkgRes?.text) {
          const pkg = JSON.parse(pkgRes.text);
          kind = pkg?.workspaces ? "npm workspace" : "Node";
          pm = await packageManagerFor(dir);
          const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
          // Only import scripts that make sense as top-level actions; skip internal/dev-noise ones.
          for (const [sn, sv] of Object.entries(scripts)) {
            if (typeof sv !== "string") continue;
            if (/^(lint|format|clean|prepare|prepublish|postinstall|preinstall|typecheck|check)(:.*)?$/i.test(sn) && !["typecheck", "check"].includes(sn)) continue;
            const mode = guessMode(sn, `${pm} run ${sn}`);
            actions[sn] = { command: `${pm} run ${sn}`, mode };
            found = true;
          }
        }
      } catch {}
      // Python
      try {
        const pyproject = await Workspace.ReadFileAsync(`${prefix}pyproject.toml`);
        const req = await Workspace.ReadFileAsync(`${prefix}requirements.txt`);
        if (pyproject?.text || req?.text) {
          kind = kind || "Python";
          if (pyproject?.text && pyproject.text.includes("[tool.poetry]")) {
            actions.install = actions.install ?? { command: "poetry install", mode: "once" };
            actions.start = actions.start ?? { command: "poetry run python main.py", mode: "background" };
            actions.stop = actions.stop ?? { command: "pkill -f 'python main.py'", mode: "once" };
          } else {
            const hasUvicorn = (pyproject?.text ?? "").includes("uvicorn") || (req?.text ?? "").includes("uvicorn");
            actions.install = actions.install ?? { command: "python -m pip install -r requirements.txt", mode: "once" };
            actions.start = actions.start ?? { command: hasUvicorn ? "uvicorn main:app --reload" : "python main.py", mode: "background" };
            actions.stop = actions.stop ?? { command: hasUvicorn ? "pkill -f uvicorn" : "pkill -f 'python main.py'", mode: "once" };
          }
          found = true;
        }
      } catch {}
      // Go
      try {
        const gomod = await Workspace.ReadFileAsync(`${prefix}go.mod`);
        if (gomod?.text) {
          kind = kind || "Go";
          actions.build = actions.build ?? { command: "go build ./...", mode: "once" };
          actions.test = actions.test ?? { command: "go test ./...", mode: "once" };
          actions.start = actions.start ?? { command: "go run ./...", mode: "background" };
          actions.stop = actions.stop ?? { command: "pkill -f 'go run'", mode: "once" };
          found = true;
        }
      } catch {}
      // Rust (without overriding package scripts; only when no node project)
      if (!found) {
        try {
          const cargo = await Workspace.ReadFileAsync(`${prefix}Cargo.toml`);
          if (cargo?.text) {
            kind = kind || "Rust";
            actions.build = actions.build ?? { command: "cargo build", mode: "once" };
            actions.package = actions.package ?? { command: "cargo build --release", mode: "once" };
            actions.test = actions.test ?? { command: "cargo test", mode: "once" };
            actions.start = actions.start ?? { command: "cargo run", mode: "background" };
            actions.stop = actions.stop ?? { command: "pkill -f cargo", mode: "once" };
            found = true;
          }
        } catch {}
      }
      // Docker Compose
      try {
        for (const file of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
          const st = await Workspace.StatAsync(`${prefix}${file}`);
          if (st?.exists) {
            kind = kind || "Docker Compose";
            const dc = `docker compose -f ${prefix}${file}`;
            actions.start = actions.start ?? { command: `${dc} up -d`, mode: "background" };
            actions.stop = actions.stop ?? { command: `${dc} down`, mode: "once" };
            actions.restart = actions.restart ?? { command: `${dc} restart`, mode: "once" };
            actions.build = actions.build ?? { command: `${dc} build`, mode: "once" };
            actions.package = actions.package ?? { command: `${dc} build`, mode: "once" };
            found = true;
            break;
          }
        }
      } catch {}
      // Makefile
      try {
        const make = await Workspace.ReadFileAsync(`${prefix}Makefile`);
        if (make?.text && !found) {
          kind = kind || "Makefile";
          for (const m of make.text.matchAll(/^([A-Za-z0-9_.-]+):/gm)) {
            const sn = m[1];
            if (["all", "clean", "install", "build", "run", "start", "stop", "dev", "test"].includes(sn)) {
              actions[sn] = actions[sn] ?? { command: `make ${sn}`, mode: guessMode(sn) };
              found = true;
            }
          }
        }
      } catch {}
      if (found) {
        // Common aliases, without inventing conflicting ones.
        if (actions.start == null) {
          const bg = Object.keys(actions).find((n) => actions[n].mode === "background");
          if (bg) actions.start = actions[bg];
        }
        if (actions.restart == null && actions.start != null) {
          actions.restart = { sequence: actions.stop != null ? ["stop", "start"] : ["stop", "start"], mode: "once" };
        }
        const name = dir === "." ? rootName || "根项目" : dir.split("/").filter(Boolean).pop() || dir;
        projects.push({ name, dir, actions, auto: true, kind } as any);
      }
      return found;
    }
    await addDir(".", "根项目");
    try {
      const entries = await Workspace.ListDirAsync("");
      const dirs = entries
        .filter((e) => e.isDir && !e.name.startsWith(".") && !skip.has(e.name))
        .slice(0, 20);
      for (const d of dirs) {
        await addDir(d.path || d.name, d.name);
      }
      // One more level for common layouts like services/* or apps/*.
      if (projects.length <= 1) {
        for (const d of dirs.slice(0, 8)) {
          try {
            const subs = await Workspace.ListDirAsync(d.path || d.name);
            for (const s of subs.filter((e) => e.isDir && !e.name.startsWith(".") && !skip.has(e.name)).slice(0, 8)) {
              const subPath = s.path || `${d.path || d.name}/${s.name}`;
              await addDir(subPath, s.name);
            }
          } catch {}
        }
      }
    } catch {}
    return projects;
  }

  function ensureActions(sid: string | undefined): ActionsState {
    const session = sid ? Sessions.Get(sid) : Sessions.Routed();
    const root = session?.directory ?? "";
    const key = `${sid ?? ""}:${root}:${actionsNonce}`;
    const cur = actionsCache.current;
    if (cur && cur.key === key) return cur;
    if (actionsLoading) return cur ?? { key, loading: true, projects: [], errors: [], root, configPath: "" };
    actionsLoading = true;
    const placeholder: ActionsState = { key, loading: true, projects: cur?.projects ?? [], errors: [], root, configPath: cur?.configPath ?? "" };
    actionsCache.current = placeholder;
    task.spawn(async () => {
      const errors: string[] = [];
      let projects: ActionProject[] = [];
      let configPath = "";
      try {
        let text: string | null = null;
        for (const rel of [".opencode/actions.json", "opencode.actions.json"]) {
          try {
            const res = await Workspace.ReadFileAsync(rel);
            if (res?.text != null && res.text.trim() !== "") {
              text = res.text;
              configPath = rel;
              break;
            }
          } catch {}
        }
        if (text != null) {
          const parsed = parseActionsConfig(text);
          projects = parsed.projects;
          errors.push(...parsed.errors);
        } else {
          projects = await discoverActions(root);
        }
      } catch (e) {
        errors.push(String(e));
      }
      if (actionsCache.current?.key === key) {
        actionsCache.current = { key, loading: false, projects, errors, root, configPath };
      }
      actionsLoading = false;
      changed.Fire();
    });
    return placeholder;
  }

  function logLine(project: string, action: string, line: string): void {
    const key = `${project}:${action}`;
    let st = runStates.get(key);
    if (!st) {
      st = { status: "running", logs: [] };
      runStates.set(key, st);
    }
    const text = String(line ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    st.logs.push(text);
    if (st.logs.length > 80) st.logs.splice(0, st.logs.length - 80);
    scheduleActionsFire();
  }

  function setRunState(project: string, action: string, state: Partial<RunState>): void {
    const key = `${project}:${action}`;
    const cur = runStates.get(key) ?? { status: "stopped", logs: [] };
    runStates.set(key, { ...cur, ...state });
    scheduleActionsFire();
  }

  function shellSpec(project: ActionProject, action: ActionDef, command: string): ProcessSpec {
    const root = actionsCache.current?.root ?? "";
    const base = joinRoot(root, project.dir);
    const cwd = action.cwd ? joinRoot(base, action.cwd) : base;
    return {
      program: "/bin/zsh",
      args: ["-lc", command],
      cwd,
      env: action.env,
      timeout: action.timeout,
    };
  }

  function stopProject(project: ActionProject, explicitAction?: string): void {
    for (const [key, entry] of Array.from(bgHandles.entries())) {
      if (entry.project !== project.name) continue;
      try {
        entry.handle.Kill();
      } catch {}
      bgHandles.delete(key);
      setRunState(project.name, entry.action, { status: "stopped", message: "已停止" });
    }
    const stopDef = project.actions.stop;
    if (stopDef?.command) {
      const spec = shellSpec(project, stopDef, stopDef.command);
      task.spawn(async () => {
        try {
          const out = await Process.RunAsync(spec);
          setRunState(project.name, "stop", {
            status: out.ok ? "success" : "failed",
            exitCode: out.code,
            message: out.ok ? "停止命令完成" : (out.stderr || out.error || "").slice(0, 200),
          });
        } catch (e) {
          setRunState(project.name, "stop", { status: "failed", message: String(e) });
        }
        changed.Fire();
      });
    } else if (explicitAction !== "stop") {
      setRunState(project.name, "stop", { status: "success", message: "已停止" });
    }
  }

  async function executeAction(project: ActionProject, name: string): Promise<void> {
    if (name === "stop") {
      stopProject(project, "stop");
      return;
    }
    const action = project.actions[name];
    if (!action) throw new Error(`动作不存在: ${project.name}.${name}`);
    if (action.sequence) {
      for (const sub of action.sequence) {
        if (sub === "stop") {
          stopProject(project, "stop");
          await new Promise((r) => setTimeout(r, 150));
        } else {
          await executeAction(project, sub);
        }
      }
      return;
    }
    if (!action.command) return;
    const spec = shellSpec(project, action, action.command);
    const key = `${project.name}:${name}`;
    if ((action.mode ?? "once") === "background") {
      if (bgHandles.has(key)) {
        Toast.Info("项目动作", `${project.name} · ${actionLabel(name)} 已在运行`);
        return;
      }
      runStates.set(key, { status: "running", logs: [], startedAt: Date.now() });
      const handle = Process.Spawn(spec);
      bgHandles.set(key, { project: project.name, action: name, handle });
      handle.Output.Connect((stream, line) => {
        logLine(project.name, name, line);
      });
      handle.Exited.Connect((exit) => {
        bgHandles.delete(key);
        setRunState(project.name, name, {
          status: exit.killed ? "stopped" : exit.code === 0 ? "success" : "failed",
          exitCode: exit.code,
          message: exit.killed ? "已停止" : exit.error ?? "",
        });
        changed.Fire();
      });
      Toast.Info("项目动作", `已启动 ${project.name} · ${actionLabel(name)}`);
      scheduleActionsFire();
      return;
    }
    runStates.set(key, { status: "running", logs: [], startedAt: Date.now() });
    scheduleActionsFire();
    try {
      const out = await Process.RunAsync(spec);
      const logs = (out.stdout + (out.stderr ? "\n" + out.stderr : "")).trim();
      setRunState(project.name, name, {
        status: out.ok ? "success" : "failed",
        exitCode: out.code,
        message: out.ok ? "" : (out.error ?? "").slice(0, 200),
        logs: logs ? logs.split(/\r?\n/).slice(-80) : [],
      });
      if (out.ok) Toast.Success("项目动作", `${project.name} · ${actionLabel(name)} 完成`);
      else Toast.Error("项目动作", `${project.name} · ${actionLabel(name)} 失败${out.code != null ? " (exit " + out.code + ")" : ""}`);
    } catch (e) {
      setRunState(project.name, name, { status: "failed", message: String(e) });
      Toast.Error("项目动作", `${project.name} · ${actionLabel(name)}: ${String(e)}`);
    }
    changed.Fire();
  }

  function runAction(project: ActionProject, name: string): void {
    task.spawn(async () => {
      try {
        await executeAction(project, name);
      } catch (e) {
        Toast.Error("项目动作", String(e));
      }
    });
  }

  function restartProject(project: ActionProject): void {
    if (project.actions.restart) {
      runAction(project, "restart");
      return;
    }
    const bg = Object.keys(project.actions).find((n) => project.actions[n].mode === "background");
    task.spawn(async () => {
      stopProject(project, "stop");
      await new Promise((r) => setTimeout(r, 200));
      if (bg) await executeAction(project, bg);
    });
  }

  // ---- Project actions panel: a clean, curated action set per project ----
  // UI priority: curated core actions first, then "更多" expandable for the rest.
  const CORE_ACTIONS = ["install", "build", "package", "start", "stop", "restart", "dev", "serve", "run", "test"];
  const CORE_LABELS: Record<string, string> = {
    install: "安装",
    build: "构建",
    package: "打包",
    start: "启动",
    stop: "停止",
    restart: "重启",
    dev: "开发",
    serve: "服务",
    run: "运行",
    test: "测试",
  };
  function projectKindLabel(project: ActionProject): string {
    const k = (project as any).kind;
    if (k) return String(k);
    return project.auto ? "自动发现" : "配置";
  }
  function splitActions(project: ActionProject): { core: string[]; extra: string[] } {
    const names = Object.keys(project.actions);
    const core = names.filter((n) => CORE_LABELS[n] != null);
    const extra = names.filter((n) => CORE_LABELS[n] == null && n !== "stop" && n !== "restart");
    // Remove duplicate "stop"/"restart" buttons from extra; they are rendered separately.
    return { core, extra };
  }
  function extraLabel(project: ActionProject, name: string): string {
    return name;
  }
  const extraOpen = new Set<string>();

  ctx.AddPanel({
    id: "project-actions",
    title: "项目动作",
    description: "多项目一键构建、打包、启动、停止、重启",
    icon: "task",
    order: 13,
    width: 500,
    render: (view, props) => {
      const data = ensureActions(props.sessionId);
      const sig = data.projects
        .map((p) => {
          const states = Object.keys(p.actions)
            .map((a) => {
              const st = runStates.get(`${p.name}:${a}`);
              return `${a}:${st?.status ?? ""}:${st?.logs.length ?? 0}`;
            })
            .join(",");
          return `${p.name}:${p.dir}:${states}`;
        })
        .join("|");
      return view.Memo(
        "project-actions-panel",
        `${changed.Version()}:${actionsNonce}:${data.key}:${data.loading}:${data.errors.join(";")}:${sig}:${Array.from(extraOpen).join(",")}`,
        () => (
          <col key="project-actions" w="full" h="full" minW={0} fill="bg-base" gap={8} pad={12} scrollY>
            <row gap={8} align="center">
              <icon size={16} color="text-interactive">
                task
              </icon>
              <text size={14} weight="semibold" color="text-strong">
                项目动作
              </text>
              <text size={11} color="text-faint">
                {data.projects.length} 个项目
              </text>
              <row grow={1} />
              <button
                key="actions-refresh"
                text="刷新"
                size="small"
                variant="ghost"
                onPress={() => {
                  actionsNonce += 1;
                  actionsCache.current = null;
                  changed.Fire();
                }}
              />
            </row>
            {data.configPath ? (
              <text size={11} color="text-faint">
                配置: {data.configPath}
              </text>
            ) : (
              <text size={11} color="text-faint">
                自动发现的默认动作；可在工作区新建 .opencode/actions.json 固化自定义动作。
              </text>
            )}
            {data.errors.length > 0 ? (
              <col gap={2} pad={8} radius={6} fill="surface-1" border="status-danger" borderWidth={1}>
                {data.errors.map((e, i) => (
                  <text key={`act-err-${i}`} size={11} color="status-danger">
                    {e}
                  </text>
                ))}
              </col>
            ) : null}
            {data.loading && data.projects.length === 0 ? (
              <text size={12} color="text-muted">
                正在读取项目动作配置…
              </text>
            ) : null}
            {!data.loading && data.projects.length === 0 ? (
              <text size={12} color="text-muted">
                没有发现可运行的项目。可在工作区创建 .opencode/actions.json 定义 projects 与 actions。
              </text>
            ) : null}
            {data.projects.map((project) => {
              const { core, extra } = splitActions(project);
              const bgActions = Object.keys(project.actions).filter((n) => project.actions[n].mode === "background");
              const anyRunning = bgActions.some((n) => bgHandles.has(`${project.name}:${n}`));
              const latestKey = Object.keys(project.actions)
                .map((n) => ({ n, st: runStates.get(`${project.name}:${n}`) }))
                .filter((x) => x.st)
                .sort((a, b) => (b.st!.startedAt ?? 0) - (a.st!.startedAt ?? 0))[0];
              const showExtra = extraOpen.has(`${project.name}:${project.dir}`);
              const hasRestart = project.actions.restart != null || bgActions.length > 0;
              const hasStop = project.actions.stop != null || bgActions.length > 0;
              return (
                <col key={`${project.name}-${project.dir}`} w="full" gap={5} pad={8} radius={8} fill="surface-1" border="border-weak" borderWidth={1}>
                  <row gap={6} align="center">
                    <text size={12} weight="semibold" color="text-strong" truncate>
                      {project.name}
                    </text>
                    <text size={11} color="text-faint" truncate>
                      {project.dir}
                    </text>
                    <text size={10} color="text-faint">
                      {projectKindLabel(project)}
                    </text>
                    {anyRunning ? (
                      <text size={11} weight="semibold" color="status-success">
                        ● 运行中
                      </text>
                    ) : null}
                  </row>
                  <row gap={4} align="center" wrap>
                    {core.map((name) => {
                      const st = runStates.get(`${project.name}:${name}`);
                      const running = st?.status === "running";
                      const label = CORE_LABELS[name] ?? name;
                      // stop/restart handled as dedicated buttons below; skip them here.
                      if (name === "stop" || name === "restart") return null;
                      const variant = name === "start" || name === "dev" || name === "serve" || name === "run" ? "contrast" : "ghost";
                      return (
                        <button
                          key={`${project.name}-${name}`}
                          text={`${label}${running ? "…" : ""}`}
                          size="small"
                          variant={running ? "ghost" : variant}
                          onPress={() => {
                            runAction(project, name);
                          }}
                        />
                      );
                    })}
                    {hasStop ? (
                      <button
                        key={`${project.name}-__stop`}
                        text="停止"
                        size="small"
                        variant="ghost"
                        onPress={() => {
                          stopProject(project, "stop");
                          changed.Fire();
                        }}
                      />
                    ) : null}
                    {hasRestart ? (
                      <button
                        key={`${project.name}-__restart`}
                        text="重启"
                        size="small"
                        variant="ghost"
                        onPress={() => {
                          restartProject(project);
                        }}
                      />
                    ) : null}
                    {extra.length > 0 ? (
                      <row
                        key={`${project.name}-more`}
                        role="button"
                        label={showExtra ? "收起更多动作" : "展开更多动作"}
                        gap={3}
                        align="center"
                        px={6}
                        py={4}
                        radius={6}
                        hover="surface-hover"
                        onPress={() => {
                          const k = `${project.name}:${project.dir}`;
                          if (extraOpen.has(k)) extraOpen.delete(k);
                          else extraOpen.add(k);
                          changed.Fire();
                        }}
                      >
                        <text size={11} color="text-faint">
                          {showExtra ? "收起" : `更多 (${extra.length})`}
                        </text>
                        <icon size={11} color="icon-weak">
                          {showExtra ? "chevron-up" : "chevron-down"}
                        </icon>
                      </row>
                    ) : null}
                  </row>
                  {showExtra && extra.length > 0 ? (
                    <row gap={4} align="center" wrap>
                      {extra.map((name) => {
                        const st = runStates.get(`${project.name}:${name}`);
                        const running = st?.status === "running";
                        return (
                          <button
                            key={`${project.name}-x-${name}`}
                            text={`${extraLabel(project, name)}${running ? "…" : ""}`}
                            size="small"
                            variant="ghost"
                            onPress={() => {
                              runAction(project, name);
                            }}
                          />
                        );
                      })}
                    </row>
                  ) : null}
                  {latestKey?.st ? (
                    <col gap={2} w="full">
                      <text
                        size={11}
                        color={
                          latestKey.st.status === "running"
                            ? "status-warning"
                            : latestKey.st.status === "success"
                              ? "status-success"
                              : latestKey.st.status === "failed"
                                ? "status-danger"
                                : "text-faint"
                        }
                      >
                        {actionLabel(latestKey.n)}:{" "}
                        {latestKey.st.status === "running"
                          ? "运行中"
                          : latestKey.st.status === "success"
                            ? "成功"
                            : latestKey.st.status === "failed"
                              ? `失败${latestKey.st.exitCode != null ? " (exit " + latestKey.st.exitCode + ")" : ""}`
                              : "已停止"}
                        {latestKey.st.message ? ` · ${latestKey.st.message}` : ""}
                      </text>
                      {latestKey.st.logs.length > 0 ? (
                        <col key={`${project.name}-logs`} gap={1} maxH={150} scrollY w="full" pad={6} radius={4} fill="bg-base">
                          {latestKey.st.logs.slice(-20).map((line, i) => (
                            <text key={`log-${i}`} size={10} mono color="text-muted" truncate>
                              {line}
                            </text>
                          ))}
                        </col>
                      ) : null}
                    </col>
                  ) : null}
                </col>
              );
            })}
          </col>
        )
      );
    },
  });

  ctx.AddCommand({
    id: "open-project-dir",
    title: "在编辑器中打开项目目录",
    group: "OpenCode 定制",
    requiresSession: true,
    run: () => {
      const apps = allEditorApps();
      const preferred = preferredEditor(apps);
      if (!preferred) {
        Toast.Error("打开项目目录", "没有找到可用的编辑器");
        return;
      }
      const s = Sessions.Routed();
      openProjectDirIn(preferred, s?.id);
    },
  });

  ctx.AddCommand({
    id: "open-project-actions",
    title: "打开项目动作",
    group: "OpenCode 定制",
    requiresSession: true,
    run: () => {
      Layout.OpenPanel("project-actions");
    },
  });

  ctx.AddCommand({
    id: "reload-project-actions",
    title: "刷新项目动作配置",
    group: "OpenCode 定制",
    requiresSession: true,
    run: () => {
      actionsNonce += 1;
      actionsCache.current = null;
      changed.Fire();
      Toast.Info("项目动作", "已重新读取动作配置");
    },
  });

  // ---- Commands ----
  ctx.AddCommand({
    id: "open-git-changes",
    title: "打开多项目 Git 变更",
    group: "OpenCode 定制",
    requiresSession: true,
    run: () => {
      Layout.OpenPanel("git-changes");
    },
  });

  ctx.AddCommand({
    id: "open-terminal",
    title: "在终端中打开当前项目",
    group: "OpenCode 定制",
    requiresSession: true,
    bind: "mod+shift+o",
    run: () => {
      const s = Sessions.Routed();
      if (Terminal.Available()) {
        const sid = s?.id ?? null;
        const hasTerminal = sid != null && Terminal.List(sid, []).length > 0;
        Terminal.OpenAsync(sid, !hasTerminal);
      }
    },
  });

  console.log(`[custom] loaded on contract ${ctx.contract}`);
});
