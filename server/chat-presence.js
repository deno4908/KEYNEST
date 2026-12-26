// Ephemeral foreground presence. No database writes or public user directory.
export function createChatPresence({ changed, graceMs = 5000, retentionMs = 86400000, maxHistory = 10000 }) {
  const members = new Map(), history = new Map();
  let stopped = false;
  const update = (client, active) => {
    if (stopped || client.active === active) return;
    client.active = active;
    const uid = client.uid;
    if (active) {
      let group = members.get(uid);
      if (!group) members.set(uid, group = new Set());
      group.add(client);
      let state = history.get(uid);
      if (!state) history.set(uid, state = { online: false, lastSeen: null });
      clearTimeout(state.timer);
      state.timer = undefined;
      state.lastSeen = null;
      if (!state.online) { state.online = true; changed(uid); }
    } else {
      const group = members.get(uid);
      group?.delete(client);
      if (group?.size) return;
      members.delete(uid);
      const state = history.get(uid);
      if (!state?.online || state.timer) return;
      const lastSeen = Date.now();
      state.timer = setTimeout(() => {
        state.timer = undefined;
        if (stopped || members.has(uid)) return;
        state.online = false;
        state.lastSeen = lastSeen;
        changed(uid);
      }, graceMs);
      state.timer.unref?.();
    }
  };
  return {
    update,
    snapshot(peers) {
      if (!peers) return null;
      const result = { observed_at: new Date().toISOString() };
      for (const role of ['customer', 'seller']) {
        if (!peers[role]) continue;
        const state = history.get(peers[role]);
        result[role] = { online: state?.online === true, last_seen_at: state?.lastSeen ? new Date(state.lastSeen).toISOString() : null };
      }
      return result;
    },
    prune() {
      const now = Date.now();
      for (const [uid, state] of history) {
        if (!state.online && (now - state.lastSeen > retentionMs || history.size > maxHistory)) history.delete(uid);
      }
    },
    close() {
      stopped = true;
      for (const state of history.values()) clearTimeout(state.timer);
      history.clear(); members.clear();
    },
  };
}
