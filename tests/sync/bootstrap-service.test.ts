import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import { describe, expect, it, vi } from "vitest";
import { BootstrapService } from "../../src/sync/bootstrap-service";
import { calculateGitBlobId } from "../../src/sync/conflict-resolver";
import { DeviceSpecificPaths } from "../../src/sync/device-specific";
import type { GitLabBranch, GitLabTreeItem } from "../../src/gitlab/types";

vi.mock("obsidian", () => ({
  normalizePath: (path: string) => path === ""
    ? "/"
    : path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, ""),
}));

function bytes(value: string | number[]): Uint8Array {
  return typeof value === "string"
    ? new TextEncoder().encode(value)
    : Uint8Array.from(value);
}

function arrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
}

async function zip(
  entries: Array<{ path: string; content?: string | number[]; externalFileAttributes?: number }>,
): Promise<ArrayBuffer> {
  const writer = new ZipWriter(new BlobWriter("application/zip"));
  for (const entry of entries) {
    if (entry.content === undefined) {
      await writer.add(entry.path, undefined, {
        directory: true,
        externalFileAttributes: entry.externalFileAttributes,
      });
    } else if (typeof entry.content === "string") {
      await writer.add(entry.path, new TextReader(entry.content), {
        externalFileAttributes: entry.externalFileAttributes,
      });
    } else {
      await writer.add(entry.path, new Uint8ArrayReader(bytes(entry.content)), {
        externalFileAttributes: entry.externalFileAttributes,
      });
    }
  }
  const blob = await writer.close();
  return await blob.arrayBuffer();
}

function fakeVault(initialFiles: Record<string, Uint8Array> = {}) {
  const files = new Map(Object.entries(initialFiles));
  const folders = new Set<string>(["", ".obsidian"]);
  const calls: Array<[string, string]> = [];

  for (const path of files.keys()) {
    const parts = path.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      current = current === "" ? part : `${current}/${part}`;
      folders.add(current);
    }
  }

  const adapterMethods = {
    list: vi.fn(async (path: string) => {
      const prefix = path === "" ? "" : `${path}/`;
      const localFiles = new Set<string>();
      const localFolders = new Set<string>();

      for (const file of files.keys()) {
        if (!file.startsWith(prefix)) {
          continue;
        }
        const rest = file.slice(prefix.length);
        const firstSlash = rest.indexOf("/");
        if (firstSlash === -1) {
          localFiles.add(file);
        } else {
          localFolders.add(`${prefix}${rest.slice(0, firstSlash)}`);
        }
      }

      for (const folder of folders) {
        if (folder === path || !folder.startsWith(prefix)) {
          continue;
        }
        const rest = folder.slice(prefix.length);
        if (rest !== "" && !rest.includes("/")) {
          localFolders.add(folder);
        }
      }

      return { files: [...localFiles], folders: [...localFolders] };
    }),
    exists: vi.fn(async (path: string) => files.has(path) || folders.has(path)),
    read: vi.fn(async (path: string) => new TextDecoder().decode(files.get(path))),
    mkdir: vi.fn(async (path: string) => {
      calls.push(["mkdir", path]);
      folders.add(path);
    }),
    readBinary: vi.fn(async (path: string) => {
      const data = files.get(path);
      if (!data) throw new Error(`missing ${path}`);
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    }),
    writeBinary: vi.fn(async (path: string, data: ArrayBuffer) => {
      calls.push(["writeBinary", path]);
      const parts = path.split("/");
      parts.pop();
      let current = "";
      for (const part of parts) {
        current = current === "" ? part : `${current}/${part}`;
        folders.add(current);
      }
      files.set(path, new Uint8Array(data.slice(0)));
    }),
  };
  // Like Obsidian's adapter, a class instance whose methods live on the prototype.
  const adapter = Object.create(adapterMethods) as typeof adapterMethods;

  return {
    vault: { configDir: ".obsidian", adapter },
    read(path: string) {
      return files.get(path);
    },
    calls,
  };
}

function fakeClient(options: {
  branch?: GitLabBranch;
  tree?: GitLabTreeItem[];
  archive?: ArrayBuffer;
  blobs?: Record<string, string>;
}) {
  const branch =
    options.branch ??
    ({ name: "main", can_push: true, commit: { id: "commit-sha", parent_ids: ["base"] } } satisfies GitLabBranch);

  return {
    getBranch: vi.fn(async () => branch),
    getTree: vi.fn(async () => options.tree ?? []),
    getRawBlob: vi.fn(async (blobId: string) => {
      const text = options.blobs?.[blobId];
      return text === undefined ? null : arrayBuffer(bytes(text));
    }),
    downloadArchive: vi.fn(async () => {
      if (options.archive === undefined) {
        throw new Error("archive not configured");
      }
      return options.archive;
    }),
  };
}

function fakeJournal() {
  return {
    suppress: vi.fn(<T>(operation: () => Promise<T>) => operation()),
  };
}

async function fixture(options: {
  localFiles?: Record<string, Uint8Array>;
  branch?: GitLabBranch;
  tree?: GitLabTreeItem[];
  archive?: ArrayBuffer;
  blobs?: Record<string, string>;
  journal?: ReturnType<typeof fakeJournal>;
  deviceSpecific?: string[];
}) {
  const vault = fakeVault(options.localFiles);
  const client = fakeClient(options);
  const journal = options.journal ?? fakeJournal();
  const service = new BootstrapService({
    vault: vault.vault as any,
    client,
    journal: journal as any,
    deviceSpecific: new DeviceSpecificPaths(".obsidian", options.deviceSpecific ?? []),
  });

  return { ...vault, client, journal, service };
}

describe("BootstrapService", () => {
  it("strips exactly one generated archive root and skips the active plugin directory", async () => {
    const archive = await zip([
      { path: "generated-root/folder/note.md", content: "hello" },
      { path: "generated-root/.obsidian/plugins/envoy/main.js", content: "remote plugin" },
    ]);
    const setup = await fixture({
      localFiles: {
        ".obsidian/plugins/envoy/main.js": bytes("local plugin"),
      },
      tree: [
        { id: "blob-note", name: "note.md", type: "blob", path: "folder/note.md", mode: "100644" },
        {
          id: "blob-plugin",
          name: "main.js",
          type: "blob",
          path: ".obsidian/plugins/envoy/main.js",
          mode: "100644",
        },
      ],
      archive,
    });

    await setup.service.merge();

    expect(setup.read("folder/note.md")).toEqual(bytes("hello"));
    expect(setup.read(".obsidian/plugins/envoy/main.js")).toEqual(bytes("local plugin"));
    expect(setup.read("generated-root/folder/note.md")).toBeUndefined();
  });

  it("skips files from outside the vault that an older version uploaded", async () => {
    const archive = await zip([
      { path: "root/file:C:/" },
      { path: "root/file:C:/Users/me/outside.md", content: "outside" },
      { path: "root/note.md", content: "hello" },
    ]);
    const setup = await fixture({ archive });

    await setup.service.merge();

    expect(setup.read("note.md")).toEqual(bytes("hello"));
    expect(setup.calls).toEqual([["writeBinary", "note.md"]]);
  });

  it("ignores the generated ZIP root entry before checking materialized symlinks", async () => {
    const archive = await zip([
      {
        path: "generated-root/",
        externalFileAttributes: 0o120000 << 16,
      },
      { path: "generated-root/note.md", content: "remote" },
    ]);
    const setup = await fixture({ archive });

    await setup.service.merge();

    expect(setup.read("note.md")).toEqual(bytes("remote"));
  });

  it.each([
    "root/../escape.md",
    "/absolute.md",
    "root/folder/..\\escape.md",
  ])("rejects unsafe archive entry %s without persisting state", async (path) => {
    const setup = await fixture({
      tree: [],
      archive: await zip([{ path, content: "bad" }]),
    });

    await expect(setup.service.merge()).rejects.toThrow("Unsafe GitLab archive entry");

    expect(setup.vault.adapter.writeBinary).not.toHaveBeenCalled();
  });

  it("rejects symlink entries when detectable", async () => {
    const setup = await fixture({
      tree: [],
      archive: await zip([
        {
          path: "root/link.md",
          content: "target",
          externalFileAttributes: 0o120000 << 16,
        },
      ]),
    });

    await expect(setup.service.merge()).rejects.toThrow("Unsafe GitLab archive entry");
  });

  it("preserves binary bytes and Unicode paths during extraction", async () => {
    const archive = await zip([
      { path: "project/Привет/emoji-🙂.md", content: "Здравствуйте" },
      { path: "project/images/pixel.png", content: [0, 255, 137, 80, 78, 71] },
    ]);
    const setup = await fixture({
      tree: [
        { id: "unicode", name: "emoji-🙂.md", type: "blob", path: "Привет/emoji-🙂.md", mode: "100644" },
        { id: "png", name: "pixel.png", type: "blob", path: "images/pixel.png", mode: "100644" },
      ],
      archive,
    });

    await setup.service.merge();

    expect(setup.read("Привет/emoji-🙂.md")).toEqual(bytes("Здравствуйте"));
    expect(setup.read("images/pixel.png")).toEqual(bytes([0, 255, 137, 80, 78, 71]));
  });

  describe("BootstrapService.preview", () => {
    it("counts remote files, local-only pushes, and both-side conflicts", async () => {
      const noteId = await calculateGitBlobId(bytes("remote"));
      const setup = await fixture({
        localFiles: {
          "Welcome.md": bytes("hello"),          // local-only -> push
          "shared.md": bytes("local version"),   // in tree, differs -> conflict
        },
        tree: [
          { id: noteId, name: "note.md", type: "blob", path: "note.md", mode: "100644" },
          { id: "shared-remote", name: "shared.md", type: "blob", path: "shared.md", mode: "100644" },
        ],
      });
      const preview = await setup.service.preview();
      expect(preview.mode).toBe("merge");
      if (preview.mode !== "merge") throw new Error("expected merge preview");
      expect(preview.remoteFileCount).toBe(2);
      expect(preview.conflictCount).toBe(1);
      expect(preview.localPushPaths).toEqual(["Welcome.md"]);
      expect(preview.localPushCount).toBe(2);
    });

    it("leaves out files that sync won't push: .gitignore matches and Envoy's log", async () => {
      const setup = await fixture({
        localFiles: {
          ".gitignore": bytes(".DS_Store\n.trash/\n"),
          ".DS_Store": bytes("x"),
          ".obsidian/.DS_Store": bytes("x"),
          ".obsidian/app.json": bytes("{}"),
          ".obsidian/envoy.log": bytes("log"),
          ".trash/old.md": bytes("old"),
          "note.md": bytes("note"),
        },
        tree: [],
      });
      const preview = await setup.service.preview();
      if (preview.mode !== "merge") throw new Error("expected merge preview");
      expect(preview.localPushPaths).toEqual([".gitignore", ".obsidian/app.json", "note.md"]);
    });

    it("applies the repository's .gitignore on a fresh device and names replaced settings", async () => {
      const setup = await fixture({
        localFiles: {
          ".obsidian/app.json": bytes("{}"),
          ".obsidian/workspace-mobile.json": bytes("{}"),
        },
        tree: [
          { id: "ignore", name: ".gitignore", type: "blob", path: ".gitignore", mode: "100644" },
          { id: "app", name: "app.json", type: "blob", path: ".obsidian/app.json", mode: "100644" },
        ],
        blobs: { ignore: ".obsidian/workspace-mobile.json\n" },
      });
      const preview = await setup.service.preview();
      if (preview.mode !== "merge") throw new Error("expected merge preview");
      expect(preview.localPushPaths).toEqual([]);
      expect(preview.conflictCount).toBe(0);
      expect(preview.replacedSettingsPaths).toEqual([".obsidian/app.json"]);
    });

    it("leaves device-specific settings out of the preview", async () => {
      const setup = await fixture({
        localFiles: {
          ".obsidian/appearance.json": bytes("phone"),
          ".obsidian/hotkeys.json": bytes("phone only"),
        },
        tree: [{ id: "a", name: "appearance.json", type: "blob", path: ".obsidian/appearance.json", mode: "100644" }],
        deviceSpecific: ["appearance.json", "hotkeys.json"],
      });
      const preview = await setup.service.preview();
      if (preview.mode !== "merge") throw new Error("expected merge preview");
      expect(preview.localPushPaths).toEqual([]);
      expect(preview.replacedSettingsPaths).toEqual([]);
      expect(preview.conflictCount).toBe(0);
    });
  });

  describe("BootstrapService.merge", () => {
    it("keeps this device's copy of a device-specific settings file", async () => {
      const archive = await zip([
        { path: "root/.obsidian/appearance.json", content: "repo" },
        { path: "root/.obsidian/hotkeys.json", content: "repo hotkeys" },
      ]);
      const setup = await fixture({
        localFiles: { ".obsidian/appearance.json": bytes("phone") },
        tree: [
          { id: "a", name: "appearance.json", type: "blob", path: ".obsidian/appearance.json", mode: "100644" },
          { id: "h", name: "hotkeys.json", type: "blob", path: ".obsidian/hotkeys.json", mode: "100644" },
        ],
        archive,
        deviceSpecific: ["appearance.json", "hotkeys.json"],
      });
      const result = await setup.service.merge();
      expect(setup.read(".obsidian/appearance.json")).toEqual(bytes("phone"));
      // No copy here yet: the device starts from the repository's.
      expect(setup.read(".obsidian/hotkeys.json")).toEqual(bytes("repo hotkeys"));
      expect(result.conflictCopyPaths).toEqual([]);
    });

    it("replaces a differing settings file with the repository's version, without a copy", async () => {
      const archive = await zip([{ path: "root/.obsidian/app.json", content: "{\"remote\":true}" }]);
      const setup = await fixture({
        localFiles: { ".obsidian/app.json": bytes("{}") },
        tree: [{ id: "a", name: "app.json", type: "blob", path: ".obsidian/app.json", mode: "100644" }],
        archive,
      });
      const result = await setup.service.merge();
      expect(setup.read(".obsidian/app.json")).toEqual(bytes("{\"remote\":true}"));
      expect(setup.read(".obsidian/app (local conflict).json")).toBeUndefined();
      expect(result.conflictCopyPaths).toEqual([]);
      expect(result.settingsChanged).toBe(true);
    });

    it("writes remote-only files", async () => {
      const archive = await zip([{ path: "root/note.md", content: "remote" }]);
      const setup = await fixture({
        tree: [{ id: "n", name: "note.md", type: "blob", path: "note.md", mode: "100644" }],
        archive,
      });
      await setup.service.merge();
      expect(setup.read("note.md")).toEqual(bytes("remote"));
    });

    it("leaves an identical local file untouched and creates no conflict copy", async () => {
      const archive = await zip([{ path: "root/note.md", content: "same" }]);
      const setup = await fixture({
        localFiles: { "note.md": bytes("same") },
        tree: [{ id: "n", name: "note.md", type: "blob", path: "note.md", mode: "100644" }],
        archive,
      });
      const result = await setup.service.merge();
      expect(setup.read("note.md")).toEqual(bytes("same"));
      expect(result.conflictCopyPaths).toEqual([]);
    });

    it("keeps both versions when a file differs on both sides", async () => {
      const archive = await zip([{ path: "root/note.md", content: "remote" }]);
      const setup = await fixture({
        localFiles: { "note.md": bytes("local") },
        tree: [{ id: "n", name: "note.md", type: "blob", path: "note.md", mode: "100644" }],
        archive,
      });
      const result = await setup.service.merge();
      expect(setup.read("note.md")).toEqual(bytes("remote"));
      expect(result.conflictCopyPaths).toEqual(["note (local conflict).md"]);
      expect(setup.read("note (local conflict).md")).toEqual(bytes("local"));
    });

    it("suffixes the conflict copy when the copy path already exists", async () => {
      const archive = await zip([{ path: "root/note.md", content: "remote" }]);
      const setup = await fixture({
        localFiles: {
          "note.md": bytes("local"),
          "note (local conflict).md": bytes("older conflict"),
        },
        tree: [{ id: "n", name: "note.md", type: "blob", path: "note.md", mode: "100644" }],
        archive,
      });
      const result = await setup.service.merge();
      expect(setup.read("note.md")).toEqual(bytes("remote"));
      expect(setup.read("note (local conflict).md")).toEqual(bytes("older conflict")); // untouched
      expect(result.conflictCopyPaths).toEqual(["note (local conflict) 2.md"]);
      expect(setup.read("note (local conflict) 2.md")).toEqual(bytes("local"));
    });

    it("leaves local-only files untouched", async () => {
      const archive = await zip([{ path: "root/note.md", content: "remote" }]);
      const setup = await fixture({
        localFiles: { "Welcome.md": bytes("hello") },
        tree: [{ id: "n", name: "note.md", type: "blob", path: "note.md", mode: "100644" }],
        archive,
      });
      await setup.service.merge();
      expect(setup.read("Welcome.md")).toEqual(bytes("hello"));
      expect(setup.read("note.md")).toEqual(bytes("remote"));
    });
  });

  describe("on low-memory devices", () => {
    async function lowMemory(options: {
      remote: Record<string, string>;
      localFiles?: Record<string, Uint8Array>;
      deviceSpecific?: string[];
      size?: number | null;
      archive?: ArrayBuffer;
    }) {
      const tree: GitLabTreeItem[] = [];
      const blobs: Record<string, string> = {};
      for (const [path, content] of Object.entries(options.remote)) {
        const id = await calculateGitBlobId(bytes(content));
        tree.push({ id, name: path.split("/").pop()!, type: "blob", path, mode: "100644" });
        blobs[id] = content;
      }
      const vault = fakeVault(options.localFiles);
      const client = {
        ...fakeClient({ tree, blobs, archive: options.archive }),
        getRepositorySize: vi.fn(async () => options.size ?? null),
      };
      const onProgress = vi.fn();
      const service = new BootstrapService({
        vault: vault.vault as any,
        client,
        deviceSpecific: new DeviceSpecificPaths(".obsidian", options.deviceSpecific ?? []),
        lowMemory: true,
        onProgress,
      });
      return { ...vault, client, onProgress, service };
    }

    const manyFiles = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`deep/folder/${i}.md`, `note ${i}`]));

    it("downloads only what is missing or different, never the archive", async () => {
      const setup = await lowMemory({
        remote: {
          "big/photo.png": "already here",
          "note.md": "remote",
          "new/note.md": "new",
          "empty.md": "",
          ".obsidian/app.json": "remote settings",
          ".obsidian/appearance.json": "remote look",
          ".obsidian/plugins/envoy/main.js": "remote plugin",
          "file:C:/Users/me/outside.md": "outside",
        },
        localFiles: {
          "big/photo.png": bytes("already here"),
          "note.md": bytes("local"),
          ".obsidian/app.json": bytes("local settings"),
          ".obsidian/appearance.json": bytes("local look"),
        },
        deviceSpecific: ["appearance.json"],
      });

      const result = await setup.service.merge();

      expect(result).toEqual({
        commitSha: "commit-sha",
        conflictCopyPaths: ["note (local conflict).md"],
        settingsChanged: true,
      });
      expect(setup.client.downloadArchive).not.toHaveBeenCalled();
      expect(setup.client.getRawBlob).toHaveBeenCalledTimes(4);
      expect(setup.read("note.md")).toEqual(bytes("remote"));
      expect(setup.read("note (local conflict).md")).toEqual(bytes("local"));
      expect(setup.read("new/note.md")).toEqual(bytes("new"));
      expect(setup.read("empty.md")).toEqual(bytes(""));
      expect(setup.read(".obsidian/app.json")).toEqual(bytes("remote settings"));
      expect(setup.read(".obsidian/appearance.json")).toEqual(bytes("local look"));
      expect(setup.read("file:C:/Users/me/outside.md")).toBeUndefined();
      expect(setup.onProgress).toHaveBeenLastCalledWith(4, 4);
    });

    it("downloads many files one by one when the repository is large or its size is unknown", async () => {
      for (const size of [500 * 1024 * 1024, null]) {
        const setup = await lowMemory({ remote: manyFiles, size });
        let active = 0;
        let peak = 0;
        const load = setup.client.getRawBlob.getMockImplementation()!;
        setup.client.getRawBlob.mockImplementation(async (id: string) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 0));
          active -= 1;
          return await load(id);
        });

        await setup.service.merge();

        expect(setup.client.downloadArchive).not.toHaveBeenCalled();
        expect(peak).toBeLessThanOrEqual(3);
        expect(setup.read("deep/folder/149.md")).toEqual(bytes("note 149"));
        expect(setup.calls.filter(([name]) => name === "mkdir")).toEqual([["mkdir", "deep"], ["mkdir", "deep/folder"]]);
      }
    });

    it("still uses the archive for many files of a small repository", async () => {
      const setup = await lowMemory({
        remote: manyFiles,
        size: 1024 * 1024,
        archive: await zip([{ path: "root/deep/folder/0.md", content: "note 0" }]),
      });

      await setup.service.merge();

      expect(setup.client.downloadArchive).toHaveBeenCalledTimes(1);
      expect(setup.client.getRawBlob).not.toHaveBeenCalled();
    });

    it("continues where an interrupted download stopped", async () => {
      const setup = await lowMemory({ remote: manyFiles });
      const load = setup.client.getRawBlob.getMockImplementation()!;
      let calls = 0;
      setup.client.getRawBlob.mockImplementation(async (id: string) => {
        calls += 1;
        if (calls === 100) throw new Error("connection lost");
        return await load(id);
      });

      await expect(setup.service.merge()).rejects.toThrow("connection lost");
      const written = setup.calls.filter(([name]) => name === "writeBinary").length;
      expect(written).toBeGreaterThan(90);

      setup.client.getRawBlob.mockClear();
      await expect(setup.service.merge()).resolves.toMatchObject({ conflictCopyPaths: [] });
      expect(setup.client.getRawBlob).toHaveBeenCalledTimes(150 - written);
    });

    it("rejects symlinks and unsafe paths before writing anything", async () => {
      for (const change of [{ mode: "120000" }, { path: "../outside.md" }]) {
        const setup = await lowMemory({ remote: { "a.md": "a", "b.md": "b" } });
        const tree = await setup.client.getTree();
        setup.client.getTree.mockResolvedValue([tree[0], { ...tree[1], ...change }]);

        await expect(setup.service.merge()).rejects.toThrow("Unsafe GitLab repository entry");
        expect(setup.calls).toEqual([]);
      }
    });
  });

  it("throws a clear error for empty remote branches", async () => {
    const setup = await fixture({
      branch: { name: "main", can_push: true, commit: { id: "", parent_ids: [] } },
    });

    await expect(setup.service.merge()).rejects.toThrow(
      "The GitLab branch has no commit to import. Create an initial commit in GitLab, then try again.",
    );

    expect(setup.client.downloadArchive).not.toHaveBeenCalled();
  });
});
