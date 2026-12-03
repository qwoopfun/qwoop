/**
 * Holders of one token on the curve, projected from the factory events. Mirrors the contract:
 * window shares become balances when claimed (the creator's are locked instead), buys add,
 * sells subtract. Deposits waiting for their claim are tracked apart.
 */

import type { FactoryEvent } from './events.js'

export class HolderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HolderError'
  }
}

export interface HolderRow {
  readonly address: string
  readonly balance: bigint
}

export class HolderBook {
  readonly asset: bigint
  creator: string | null = null
  creatorLocked = 0n
  /** Tokens the curve has sold (supply minus the curve's reserve), from the latest event. */
  sold = 0n
  settled = false
  completed = false
  private readonly balances = new Map<string, bigint>()
  private readonly deposits = new Map<string, bigint>()

  constructor(asset: bigint) {
    this.asset = asset
  }

  /** Applies one event; events of other tokens are ignored. Events must come in chain order. */
  apply(e: FactoryEvent, supply: bigint): void {
    if (e.name === 'PlatformSwept' || e.asset !== this.asset) return
    switch (e.name) {
      case 'Launched':
        this.creator = e.creator
        break
      case 'Deposited':
        this.deposits.set(e.depositor, e.walletTotal)
        break
      case 'WindowSettled':
        this.settled = true
        this.sold = supply - e.tokenReserve
        break
      case 'WindowClaimed':
        if (!this.deposits.has(e.holder)) throw new HolderError(`claim without deposit: ${e.holder}`)
        this.deposits.delete(e.holder)
        if (e.locked) this.creatorLocked += e.tokens
        else this.add(e.holder, e.tokens)
        break
      case 'Traded':
        this.sold = supply - e.tokenReserve
        if (e.isBuy) this.add(e.trader, e.tokens)
        else this.add(e.trader, -e.tokens)
        break
      case 'CurveCompleted':
        this.completed = true
        this.sold = supply - e.tokenReserve
        break
      case 'CreatorClaimed':
        break
    }
  }

  private add(address: string, delta: bigint): void {
    const next = (this.balances.get(address) ?? 0n) + delta
    if (next < 0n) throw new HolderError(`negative balance for ${address}`)
    if (next === 0n) this.balances.delete(address)
    else this.balances.set(address, next)
  }

  balanceOf(address: string): bigint {
    return this.balances.get(address) ?? 0n
  }

  /** Window deposit still waiting for its claim (microAlgo). */
  pendingDeposit(address: string): bigint {
    return this.deposits.get(address) ?? 0n
  }

  /** Number of addresses with a free balance. */
  get holderCount(): number {
    return this.balances.size
  }

  /** Free balances, largest first (ties by address, so the order is stable). */
  top(n = Infinity): HolderRow[] {
    return [...this.balances.entries()]
      .map(([address, balance]) => ({ address, balance }))
      .sort((a, b) => (a.balance === b.balance ? a.address.localeCompare(b.address) : a.balance > b.balance ? -1 : 1))
      .slice(0, n)
  }

  /** Every free balance, as a plain map (for the safety signals). */
  snapshot(): Map<string, bigint> {
    return new Map(this.balances)
  }
}
