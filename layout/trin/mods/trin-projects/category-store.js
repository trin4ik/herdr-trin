import { CoreDocument } from "./store.js";
import { categoryDocument, changeCategory, machineReady } from "./categories.js";

const documentFor = machine => new CoreDocument(machine, "trin.categories");

export const writeCategory = (machine, id, fields, creating) =>
  documentFor(machine).update(value => changeCategory(value, id, fields, creating));

export class CategoryStore {
  constructor(publish) {
    this.publish = publish;
    this.categories = [];
  }

  close() {
    const job = this.job;
    this.job = null;
    job?.retry?.cancel();
    job?.resume?.();
  }

  sync(machine, machines, cx) {
    const changed = machine !== this.machine;
    if (changed) {
      this.machine = machine;
      this.categories = [];
      this.close();
    }
    if (!machineReady(machines, machine)) {
      this.close();
      this.status = "unavailable";
    } else if (!this.job) {
      this.status = "loading";
      const job = { doc: documentFor(machine) };
      this.job = job;
      cx.spawn(task => this.follow(job, task));
    }
  }

  async follow(job, cx) {
    let failures = 0, packet, info;
    while (this.job === job) {
      try {
        info ??= await job.doc.identify();
        if (this.job !== job) return;
        const next = packet ? await job.doc.watch(packet.version, info.filtered) : await job.doc.get();
        if (this.job !== job) return;
        const previousStatus = this.status;
        if (next) {
          this.categories = categoryDocument(next.value).categories;
          packet = next;
        }
        this.status = "ready";
        failures = 0;
        if (next || previousStatus !== this.status) this.publish(cx);
      } catch {
        if (this.job !== job) return;
        // Keep the last readable list while retrying the chosen machine.
        packet = info = null;
        if (this.status !== "unavailable") {
          this.status = "unavailable";
          this.publish(cx);
        }
        await new Promise(resolve => {
          job.resume = resolve;
          job.retry = cx.timer.after(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)), resolve);
        });
      }
    }
  }
}
