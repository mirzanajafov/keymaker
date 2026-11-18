export interface ClockOffset {
  offsetMs: number
  uncertaintyMs: number
}

export function clockOffset(sentAt: number, vmNow: number, receivedAt: number): ClockOffset {
  return { offsetMs: vmNow - (sentAt + receivedAt) / 2, uncertaintyMs: (receivedAt - sentAt) / 2 }
}
