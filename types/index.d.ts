export type Req = {
  t0: number
  mainOpen: string[]
  lastMainStart: number
  lastMainEnd?: number
  reason?: string
  stopAt?: number
  baseline: string[]
  tasks: string[]
  replyId?: string
  promptId?: string
}

export type Took = { ms: number; how: 'done' | 'interrupted' | 'error' | 'superseded' }

// One plan limit as the graphical row draws it: both shares from 0 to 1.
export type Limit = { label: string; used: number; pace?: number }

// What the graphical row shows.
export type Row = { timer?: string; limits: Limit[]; cost?: string }

declare module 'claude-code' {
  interface PluginState {
    'usage-status': {
      req: Shaped<Req | null>
      took: StateFamily<Took>
      last: Shaped<number | null>
      row: Shaped<Row>
    }
  }
}
