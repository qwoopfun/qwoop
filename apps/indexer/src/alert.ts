/**
 * Something a person must look at. One JSON line on stderr with `level: 'alert'` and a stable
 * `kind`, so a log drain or uptime monitor can match on it without parsing prose.
 */
export type Alert = { kind: string; message: string } & Record<string, unknown>
export type AlertSink = (a: Alert) => void

export const consoleAlert: AlertSink = (a) => {
  console.error(JSON.stringify({ level: 'alert', time: new Date().toISOString(), ...a }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
}
