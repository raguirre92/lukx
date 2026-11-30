"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect } from "react";

/**
 * Etiquetas y eventos personalizados de Microsoft Clarity para pauta.
 * Nunca manda datos personales ni el valor de gclid/fbclid: solo "si"/"no".
 */

type ClarityFn = (...args: unknown[]) => void;
type DataLayerEntry = Record<string, unknown>;
type TrackWindow = Window & {
  clarity?: ClarityFn;
  dataLayer?: unknown[];
};

const STORAGE_KEY = "lukx_clarity_v1";
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

/** dataLayer del sitio → evento de Clarity. */
const EVENT_MAP: Record<string, string> = {
  generate_lead: "lead_enviado",
  schedule_appointment: "cita_agendada",
  click_telefono: "clic_telefono",
  click_email: "clic_email",
  click_whatsapp: "clic_whatsapp",
};

/** Un mismo evento repetido dentro de esta ventana cuenta una sola vez (p. ej. clic_whatsapp empujado por el código y por GTM). */
const DEDUPE_MS = 1000;

const SEARCH_ENGINES = /(^|\.)(google\.[a-z.]+|bing\.com|yahoo\.com|duckduckgo\.com|ecosia\.org|yandex\.[a-z.]+|baidu\.com|search\.brave\.com)$/i;

type FirstTouch = Record<(typeof UTM_KEYS)[number], string> & {
  has_gclid: "si" | "no";
  has_fbclid: "si" | "no";
  landing: string;
  canal: "google_ads" | "meta" | "organico" | "referido" | "directo";
};

// ---------- Clarity seguro ----------

let active = false;

function clarity(...args: unknown[]) {
  if (!active || typeof window === "undefined") return;
  const w = window as TrackWindow;
  try {
    if (typeof w.clarity === "function") {
      w.clarity(...args);
    } else {
      // Misma cola que usa el snippet oficial, por si aún no termina de cargar.
      const queued = function (...a: unknown[]) {
        (queued as unknown as { q: unknown[] }).q.push(a);
      } as ClarityFn;
      (queued as unknown as { q: unknown[] }).q = [args];
      w.clarity = queued;
    }
  } catch {
    /* Clarity nunca debe romper el sitio */
  }
}

const lastFired: Record<string, number> = {};

function fireEvent(name: string) {
  const now = Date.now();
  if (now - (lastFired[name] ?? -Infinity) < DEDUPE_MS) return;
  lastFired[name] = now;
  clarity("event", name);
}

// ---------- Etiquetas (primer contacto de la sesión) ----------

function classifyChannel(params: URLSearchParams, referrer: string): FirstTouch["canal"] {
  const source = (params.get("utm_source") || "").toLowerCase();
  const medium = (params.get("utm_medium") || "").toLowerCase();
  if (
    params.get("gclid") ||
    params.get("gbraid") ||
    params.get("wbraid") ||
    (source === "google" && ["cpc", "ppc", "paid"].includes(medium))
  ) {
    return "google_ads";
  }
  if (params.get("fbclid") || ["facebook", "instagram", "fb", "ig", "meta"].includes(source)) return "meta";
  if (!referrer) return "directo";
  let host = "";
  try {
    host = new URL(referrer).hostname;
  } catch {
    return "directo";
  }
  if (!host || host === window.location.hostname) return "directo";
  return SEARCH_ENGINES.test(host) ? "organico" : "referido";
}

function readFirstTouch(): FirstTouch {
  try {
    const stored = window.sessionStorage.getItem(STORAGE_KEY);
    if (stored) return JSON.parse(stored) as FirstTouch;
  } catch {
    /* storage bloqueado o corrupto: se recalcula */
  }
  const params = new URLSearchParams(window.location.search);
  const touch = {
    has_gclid: params.get("gclid") ? "si" : "no",
    has_fbclid: params.get("fbclid") ? "si" : "no",
    landing: window.location.pathname || "/",
    canal: classifyChannel(params, document.referrer || ""),
  } as FirstTouch;
  for (const key of UTM_KEYS) touch[key] = (params.get(key) || "").trim().slice(0, 100);
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(touch));
  } catch {
    /* sin storage: vale para esta página */
  }
  return touch;
}

function applyTags() {
  const touch = readFirstTouch();
  for (const key of UTM_KEYS) if (touch[key]) clarity("set", key, touch[key]);
  clarity("set", "has_gclid", touch.has_gclid);
  clarity("set", "has_fbclid", touch.has_fbclid);
  clarity("set", "landing", touch.landing);
  clarity("set", "canal", touch.canal);
}

// ---------- Gancho a dataLayer ----------

const seen = new WeakSet<object>();

function handleEntry(entry: unknown) {
  if (!entry || typeof entry !== "object" || seen.has(entry)) return;
  seen.add(entry);
  const event = (entry as DataLayerEntry).event;
  if (typeof event === "string" && EVENT_MAP[event]) fireEvent(EVENT_MAP[event]);
}

type MarkedPush = ((...items: unknown[]) => number) & { __lukxClarity?: true };

/**
 * Envuelve `dataLayer.push` sin reemplazar el array. Si GTM (u otro script)
 * reemplaza `push` después, se vuelve a envolver encima del suyo; la cadena
 * de GTM queda intacta y el WeakSet evita disparar dos veces el mismo objeto.
 * Un barrido periódico del array cubre lo que llegue por otra vía.
 */
function hookDataLayer() {
  const w = window as TrackWindow;
  if (!Array.isArray(w.dataLayer)) w.dataLayer = w.dataLayer && typeof w.dataLayer === "object" ? w.dataLayer : [];
  const dl = w.dataLayer as unknown[];
  for (const entry of dl) handleEntry(entry);
  const current = dl.push as MarkedPush;
  if (current.__lukxClarity) return;
  const wrapped: MarkedPush = function (this: unknown, ...items: unknown[]) {
    const result = current.apply(dl, items);
    try {
      for (const item of items) handleEntry(item);
    } catch {
      /* nunca romper GTM */
    }
    return result;
  };
  wrapped.__lukxClarity = true;
  dl.push = wrapped;
}

let installed = false;

function installOnce() {
  if (installed) return;
  installed = true;
  hookDataLayer();
  // GTM sustituye `push` al cargar gtm.js; revisamos y barremos cada segundo.
  window.setInterval(() => {
    try {
      hookDataLayer();
    } catch {
      /* ignore */
    }
  }, 1000);

  // inicio_formulario: primer foco en un campo de un formulario de lead, una vez por página vista.
  document.addEventListener(
    "focusin",
    (e) => {
      if (!active || pageState.formStarted) return;
      const el = e.target as HTMLElement | null;
      if (!el || !el.matches?.("input, select, textarea")) return;
      if (el instanceof HTMLInputElement && ["hidden", "submit", "button", "reset"].includes(el.type)) return;
      if (el.id === "lukx_hp" || el.tabIndex === -1) return; // honeypot
      const form = el.closest("form");
      if (!form || !isLeadForm(form)) return;
      pageState.formStarted = true;
      fireEvent("inicio_formulario");
    },
    true,
  );

  // scroll_50: una vez por página vista.
  window.addEventListener(
    "scroll",
    () => {
      if (!active || pageState.scrolled50) return;
      const doc = document.documentElement;
      const max = Math.max(doc.scrollHeight, document.body?.scrollHeight || 0);
      if (max <= 0) return;
      if ((window.scrollY + window.innerHeight) / max >= 0.5) {
        pageState.scrolled50 = true;
        fireEvent("scroll_50");
      }
    },
    { passive: true },
  );
}

function isLeadForm(form: HTMLFormElement) {
  return (
    form.id === "agenda" ||
    form.hasAttribute("data-lead-form") ||
    Boolean(form.querySelector('input[type="email"], input[type="tel"], input[autocomplete="email"], input[autocomplete="tel"]'))
  );
}

const pageState = { formStarted: false, scrolled50: false };

export default function ClarityTracking() {
  const pathname = usePathname() || "";
  const search = useSearchParams()?.toString() || "";

  useEffect(() => {
    active = true;
    installOnce();
    return () => {
      active = false;
    };
  }, []);

  // Nueva página vista: reinicia los eventos "una vez por página".
  useEffect(() => {
    pageState.formStarted = false;
    pageState.scrolled50 = false;
  }, [pathname]);

  // Etiquetas en la primera carga y en cada cambio de ruta.
  useEffect(() => {
    applyTags();
  }, [pathname, search]);

  return null;
}
