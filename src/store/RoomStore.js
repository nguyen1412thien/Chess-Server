/**
 * Abstract storage contract for PvP rooms.
 * Swap InMemoryRoomStore with a Redis-backed store + Pub/Sub adapter
 * when scaling horizontally across multiple server instances.
 */
export class RoomStore {
  get(_code) {
    throw new Error('Not implemented');
  }

  set(_code, _room) {
    throw new Error('Not implemented');
  }

  delete(_code) {
    throw new Error('Not implemented');
  }

  has(_code) {
    throw new Error('Not implemented');
  }

  values() {
    throw new Error('Not implemented');
  }

  size() {
    throw new Error('Not implemented');
  }

  clear() {
    throw new Error('Not implemented');
  }
}

export class InMemoryRoomStore extends RoomStore {
  #rooms = new Map();

  get(code) {
    return this.#rooms.get(code) ?? null;
  }

  set(code, room) {
    this.#rooms.set(code, room);
    return room;
  }

  delete(code) {
    return this.#rooms.delete(code);
  }

  has(code) {
    return this.#rooms.has(code);
  }

  values() {
    return this.#rooms.values();
  }

  size() {
    return this.#rooms.size;
  }

  clear() {
    this.#rooms.clear();
  }
}
