import { join } from 'node:path'
import { BotRuntimeService } from './bot-runtime/service'
import { BotRuntimeStore } from './bot-runtime/store'

type RuntimeOptions = ConstructorParameters<typeof BotRuntimeService>[0]
export interface DigitalPersonRuntimeOptions {
  enabled: boolean
  directory: string
  configure(store: BotRuntimeStore): Omit<RuntimeOptions, 'store' | 'rootDir'>
}

/** Optional application executor. Communication is constructed and closed by its own owner. */
export async function startDigitalPersonRuntime(options: DigitalPersonRuntimeOptions) {
  if (!options.enabled) return
  const store = new BotRuntimeStore(join(options.directory, 'bot-runtime.sqlite'))
  try {
    const runtime = new BotRuntimeService({ ...options.configure(store), store, rootDir: options.directory })
    let closing: Promise<void> | undefined
    return { runtime, store, close() { return closing ??= runtime.close().finally(() => store.close()) } }
  } catch (error) { store.close(); throw error }
}
