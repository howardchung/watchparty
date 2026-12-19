module.exports = class Queue {
  constructor() {
    this._items = []
    this._head = 0
  }

  get length() {
    return this._items.length - this._head
  }

  push(item) {
    this._items.push(item)
  }

  shift() {
    if (this._head === this._items.length) return undefined

    const item = this._items[this._head]

    this._items[this._head++] = undefined

    if (this._head === this._items.length) {
      this._items = []
      this._head = 0
    }

    return item
  }
}
