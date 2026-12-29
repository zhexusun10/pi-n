import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeJson } from '../atomic-file.mjs';

// This file belongs to the workbench data directory, not the shared Pi
// credential directory. Never store a bearer or a sign-in grant here.
export class RadiusSettings {
  #file;
  #state;

  constructor(file) {
    this.#file = file;
    let settings;
    try { settings = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const registrations = {};
    for (const [key, id] of Object.entries(settings?.registrations ?? {})) {
      if (/^[a-f0-9]{64}$/.test(key) && typeof id === 'string' &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
        registrations[key] = id;
      }
    }
    this.#state = { enabled: settings?.enabled === true, registrations };
  }

  get enabled() { return this.#state.enabled; }

  #save(next) {
    writeJson(this.#file, next);
    this.#state = next;
  }

  setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw Error('Invalid Radius preference');
    if (enabled !== this.enabled) this.#save({ ...this.#state, enabled });
  }

  // Radius grants and addresses belong to a particular organization and
  // user. Keep each registration so switching back restores its bookmark.
  serverId({ org, user }) {
    const key = createHash('sha256').update(JSON.stringify([org, user])).digest('hex');
    const { registrations } = this.#state;
    if (!registrations[key]) {
      this.#save({ ...this.#state, registrations: { ...registrations, [key]: randomUUID() } });
    }
    return this.#state.registrations[key];
  }
}
