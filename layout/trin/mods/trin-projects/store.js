// Machine-local JSON documents. Any mod can use CoreDocument with its own name.
import { appHome, exec, readTextFile } from "herdr";

let script;

async function request(machine, payload) {
  script ??= readTextFile(`${appHome()}/mods/trin-projects/coredoc.py`);
  let source;
  try {
    source = await script;
    if (!source) throw Error("Не найден coredoc.py.");
  } catch (error) {
    script = null;
    throw error;
  }
  const call = async (...args) => {
    const result = await exec("python3", ["-B", "-c", source, ...args], { on: machine, timeout: 22000 });
    if (result.code !== 0) throw Error(result.stderr || "Хранилище Herdr недоступно.");
    const reply = JSON.parse(result.stdout);
    if (!reply.ok) throw Object.assign(Error(reply.message), { kind: reply.kind });
    return reply.result;
  };
  const json = JSON.stringify(payload), chunks = json.match(/[\s\S]{1,8000}/gu);
  if (chunks.length <= 4) return call(...chunks);
  const upload = await call("upload-start");
  try {
    for (let i = 0; i < chunks.length; i += 4) await call("upload-part", upload, ...chunks.slice(i, i + 4));
    return await call("upload-finish", upload);
  } catch (error) {
    await call("upload-delete", upload).catch(() => {});
    throw error;
  }
}

export async function versionedUpdate(doc, change) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await doc.get();
    const value = change(current.value, current.version);
    if (Object.is(value, current.value)) return current;
    try {
      const { version } = await doc.set(value, current.version);
      return { value, version };
    } catch (error) {
      if (error.kind !== "conflict" || attempt === 7) throw error;
    }
  }
}

export class CoreDocument {
  constructor(machine, name) {
    this.machine = machine;
    this.name = name;
  }

  request(op, args) { return request(this.machine, { name: this.name, op, ...args }); }
  identify() { return this.request("identify"); }
  get() { return this.request("get"); }
  set(value, version) { return this.request("set", { value, version }); }
  watch(version, filtered, seconds) { return this.request("watch", { version, filtered, seconds }); }
  update(change) { return versionedUpdate(this, change); }
}
