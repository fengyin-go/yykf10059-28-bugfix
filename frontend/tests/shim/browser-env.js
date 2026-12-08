// 浏览器存储的内存替身：供 Node 下验证 IndexedDB / localStorage 双存储恢复流程。
// 仅实现本项目用到的接口，不引入第三方依赖。

function makeEvent(type, target) {
  return { type, target }
}

class MemoryStore {
  constructor(name, keyPath) {
    this.name = name
    this.keyPath = keyPath
    this.indexNames = []
    this.records = new Map()
  }
  createIndex(name) {
    this.indexNames.push(name)
  }
  _key(value) {
    return value[this.keyPath]
  }
  put(value) {
    const key = this._key(value)
    this.records.set(key, structuredClone(value))
    const req = makeRequest(undefined)
    fire(req, 'success')
    return req
  }
  get(key) {
    const value = this.records.has(key) ? structuredClone(this.records.get(key)) : undefined
    const req = makeRequest(value)
    fire(req, 'success')
    return req
  }
  getAll() {
    const value = [...this.records.values()].map((v) => structuredClone(v))
    const req = makeRequest(value)
    fire(req, 'success')
    return req
  }
  delete(key) {
    this.records.delete(key)
    const req = makeRequest(undefined)
    fire(req, 'success')
    return req
  }
  clear() {
    this.records.clear()
    const req = makeRequest(undefined)
    fire(req, 'success')
    return req
  }
}

function makeRequest(result) {
  // 不在此处自动触发 onsuccess：由调用方（工厂 / 事务）在 result 就绪后再派发事件
  return {
    result,
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
  }
}

function fire(request, type) {
  queueMicrotask(() => {
    const handler = request[`on${type}`]
    if (handler) handler(makeEvent(type, request))
  })
}

class MemoryTransaction {
  constructor(db, storeNames, mode) {
    this.db = db
    this.mode = mode
    this.storeNames = storeNames
    this.oncomplete = null
    this.onabort = null
    this.error = null
    queueMicrotask(() => {
      if (this.oncomplete) this.oncomplete(makeEvent('complete', this))
    })
  }
  objectStore(name) {
    return this.db.stores.get(name)
  }
}

class MemoryIndexedDB {
  constructor(name, version) {
    this.name = name
    this.version = version
    this.stores = new Map()
    this.objectStoreNames = {
      contains: (n) => this.stores.has(n),
    }
  }
  createObjectStore(name, options) {
    const store = new MemoryStore(name, options.keyPath)
    this.stores.set(name, store)
    return store
  }
  transaction(storeNames, mode = 'readonly') {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames]
    return new MemoryTransaction(this, names, mode)
  }
  close() {
    /* no-op */
  }
}

// 全局数据库注册表：浏览器里同源 IndexedDB 跨页面共享，测试里也保持同一注册表，
// 用 installBrowserEnv() 之间不会因为工厂重建而「丢库」。
const globalDbs = new Map()

function makeIDBFactory() {
  return {
    open(name, version) {
      const req = makeRequest(undefined)
      queueMicrotask(() => {
        let db = globalDbs.get(name)
        const isNew = !db
        if (isNew) {
          db = new MemoryIndexedDB(name, version)
          globalDbs.set(name, db)
        }
        req.result = db
        if (isNew && req.onupgradeneeded) {
          req.onupgradeneeded(makeEvent('upgradeneeded', req))
        }
        fire(req, 'success')
      })
      return req
    },
  }
}

export function installBrowserEnv(initial = {}) {
  globalThis.structuredClone =
    globalThis.structuredClone ?? ((v) => JSON.parse(JSON.stringify(v)))

  const idbFactory = makeIDBFactory()

  const memoryStorage = new Map(initial.localStorage ?? [])
  const localStorage = {
    getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
    setItem: (k, v) => void memoryStorage.set(k, String(v)),
    removeItem: (k) => void memoryStorage.delete(k),
    clear: () => memoryStorage.clear(),
    key: (i) => [...memoryStorage.keys()][i] ?? null,
    get length() {
      return memoryStorage.size
    },
  }

  const win = {
    indexedDB: idbFactory,
    localStorage,
    addEventListener: () => {},
  }
  const defineGlobal = (name, value) => {
    try {
      Object.defineProperty(globalThis, name, {
        value,
        writable: true,
        configurable: true,
      })
    } catch {
      /* 全局只读时忽略，模块内还有 window.* 兜底 */
    }
  }
  defineGlobal('window', win)
  defineGlobal('indexedDB', idbFactory)
  defineGlobal('localStorage', localStorage)
  defineGlobal('navigator', { onLine: true })

  return {
    dbs: globalDbs,
    localStorage: memoryStorage,
    /** 直接往「主库」塞历史快照，模拟另一窗口 / 上一会话已落盘的数据 */
    seedIDB(dbName, storeName, record) {
      let db = globalDbs.get(dbName)
      if (!db) {
        db = new MemoryIndexedDB(dbName, 2)
        globalDbs.set(dbName, db)
      }
      if (!db.stores.has(storeName)) {
        db.stores.set(storeName, new MemoryStore(storeName, 'key'))
      }
      db.stores.get(storeName).records.set(record.key, structuredClone(record))
    },
    reset() {
      globalDbs.clear()
      memoryStorage.clear()
    },
  }
}
