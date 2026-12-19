"use client";

import { Icon } from './Icon'
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  LABEL,
  LEVEL_WORD,
  SafeBadge,
  WHY,
  scoreTone,
} from "@/components/bits";
import { NETWORK } from "@/lib/api";
import { fmtBps } from "@/lib/format";
import { ALGOD } from "@/lib/nodes";
import type { TokenView } from "@/lib/view";

const RULES = "https://github.com/qwoopfun/qwoop/blob/main/docs/RULES.md";

const assetLink = (id: string) =>
  NETWORK === "mainnet"
    ? `https://allo.info/asset/${id}`
    : NETWORK === "testnet"
      ? `https://lora.algokit.io/testnet/asset/${id}`
      : null;
const appLink = (id: string) =>
  NETWORK === "mainnet"
    ? `https://allo.info/application/${id}`
    : NETWORK === "testnet"
      ? `https://lora.algokit.io/testnet/application/${id}`
      : null;

/** What a public node says about the token's roles: none set is what every Qwoop launch must show. */
type Roles =
  | { state: "idle" | "reading" | "failed" }
  | { state: "read"; clear: boolean; set: string[] };

/**
 * The safety badge as a button (D4, Neon: "4 pips = 4 proofs"): it opens the readings behind the score
 * and the rules every Qwoop launch keeps, each with a link a trader can check on a public explorer. The
 * token's roles are read live from an Algorand node when the panel opens, not taken from the API.
 */
export function SafeProof({ t, demo }: { t: TokenView; demo?: boolean }) {
  const [open, setOpen] = useState(false);
  const [roles, setRoles] = useState<Roles>({ state: "idle" });
  const box = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const id = useId();

  // the panel lives in <body>: on a phone the badge row scrolls and is masked, which would clip it
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = box.current?.getBoundingClientRect();
      if (r) {
        const w = Math.min(340, window.innerWidth - 24);
        setAt({
          top: r.bottom + 6,
          right: Math.min(
            Math.max(12, window.innerWidth - r.right),
            window.innerWidth - w - 12,
          ),
        });
      }
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!box.current?.contains(n) && !pop.current?.contains(n))
        setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  // another token on the same component (a client-side move): its own reading, never the last token's
  const [readFor, setReadFor] = useState(t.asset);
  if (readFor !== t.asset) {
    setReadFor(t.asset);
    setRoles({ state: "idle" });
  }

  // a failed reading is tried again the next time the panel opens
  useEffect(() => {
    if (!open && roles.state === "failed") setRoles({ state: "idle" });
  }, [open, roles.state]);

  useEffect(() => {
    if (!open || demo || roles.state !== "idle") return;
    const base = ALGOD[NETWORK];
    if (!base) return;
    setRoles({ state: "reading" });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6_000);
    let gone = false;
    fetch(`${base}/v2/assets/${encodeURIComponent(t.asset)}`, {
      signal: ctrl.signal,
    })
      .then((r) =>
        r.ok
          ? (r.json() as Promise<{ params?: Record<string, unknown> }>)
          : Promise.reject(new Error(String(r.status))),
      )
      .then((a) => {
        const set = (
          ["manager", "reserve", "freeze", "clawback"] as const
        ).filter(
          (k) => typeof a.params?.[k] === "string" && a.params[k] !== "",
        );
        if (!gone) setRoles({ state: "read", clear: set.length === 0, set });
      })
      .catch(() => {
        if (!gone) setRoles({ state: "failed" });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      // the panel closed or the token changed mid-read: this answer is dropped, the next open reads again
      gone = true;
      ctrl.abort();
    };
  }, [open, demo, roles.state, t.asset]);

  if (t.stage === "window")
    return <SafeBadge safety={t.safety} stage={t.stage} />;
  const tone = scoreTone(t.safety.score);
  const asset = demo ? null : assetLink(t.asset);
  const factory = demo || !t.factoryAppId ? null : appLink(t.factoryAppId);
  return (
    <span className="sproof" ref={box}>
      <button
        type="button"
        className="sproof-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <SafeBadge safety={t.safety} stage={t.stage} />
      </button>
      {open &&
        createPortal(
          <div
            className="sproof-pop"
            id={id}
            ref={pop}
            role="dialog"
            aria-label="What the safety score is made of"
            style={
              at ? { top: at.top, right: at.right } : { visibility: "hidden" }
            }
          >
            <p className="sproof-h">
              <b className={`tnum sproof-score is-${tone}`}>{t.safety.score}</b>
              /100 · 100 minus 10 per caution and 25 per warning
            </p>
            <p className="sproof-t">Measured now</p>
            <ul className="sproof-list">
              {t.safety.signals.map((s) => (
                <li key={s.code}>
                  <i data-level={s.level} aria-hidden="true" />
                  <span>
                    {LABEL[s.code]}
                    <small>{WHY[s.code]}</small>
                  </span>
                  <b className="tnum">
                    {s.code === "serialLauncher" ? s.value : fmtBps(s.value)}
                  </b>
                  <em data-level={s.level}>{LEVEL_WORD[s.level]}</em>
                </li>
              ))}
            </ul>
            <p className="sproof-t">Same for every Qwoop launch</p>
            <ul className="sproof-rules">
              <li>
                <Icon name="lock" size={16} />
                <span>
                  No manager, freeze or clawback
                  <small>
                    {roles.state === "read"
                      ? roles.clear
                        ? "Checked just now on an Algorand node"
                        : `Set on this token: ${roles.set.join(", ")}`
                      : roles.state === "failed"
                        ? "The node did not answer: check it on the explorer"
                        : roles.state === "reading"
                          ? "Reading the node…"
                          : "Nobody can freeze or take your tokens"}
                  </small>
                </span>
                {roles.state === "read" && (
                  <em data-level={roles.clear ? "ok" : "warning"}>
                    {roles.clear ? "verified" : "set"}
                  </em>
                )}
                {asset && (
                  <a href={asset} target="_blank" rel="noreferrer">
                    Asset ↗
                  </a>
                )}
              </li>
              <li>
                <Icon name="immutable" size={16} />
                <span>
                  Contract cannot be changed
                  <small>No update, no delete, no admin key</small>
                </span>
                {factory && (
                  <a href={factory} target="_blank" rel="noreferrer">
                    Contract ↗
                  </a>
                )}
              </li>
              <li>
                <Icon name="graduated" size={16} />
                <span>
                  Liquidity locked forever at graduation
                  <small>
                    The LP tokens stay in the factory contract: nobody can pull
                    the liquidity
                  </small>
                </span>
                <a href={RULES} target="_blank" rel="noreferrer">
                  Rules ↗
                </a>
              </li>
            </ul>
            <p className="sproof-f">
              A high score is not a promise: any token can go to zero.{" "}
              <Link href="/risks">Risks</Link>
            </p>
          </div>,
          document.body,
        )}
    </span>
  );
}
