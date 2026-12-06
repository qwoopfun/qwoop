/**
 * A group the browser refused to sign (lib/guard.ts, lib/lockerGuard.ts). Its own module, without
 * algosdk, so the code that words errors for every trade button can tell it apart before the guard loads.
 */
export class GroupRefused extends Error {}
