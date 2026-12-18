import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import tgv2n2Url from "../../assets/tgv2n2-profile.png";
// Données de ligne + métadonnées train : normalisé 2026 publié (fichier embarqué).
import { getFtEntriesOriented, isTrainSudNord, getTrainOrigine, getTrainDestination } from "../../data/ligneFT2026.ft.adapter";
import type { FTEntry } from "../../data/ligneFT";
import { useTrainDist } from "../../hooks/useTrainDist";
import type { TDPoint } from "../../hooks/useTrainDist";
import { onLtvZoneClick } from "../../lib/ltvFold";
import { ltvVoies, regrouperVoies } from "../../lib/ltvVoie";
import { TUNNEL_ZONES_PKINTERNAL } from "../../data/tunnelZones";
import { BSL_SPEEDS } from "../../data/bslSpeeds";
import { registerTrainPkProvider } from "../../lib/trainPosition";
import { LINE_PROFILE } from "../../data/lineProfile";

// ============================================================================
// FT HORIZONTALE (#28) — graphique espace-vitesse + scroll automatique.
// Reproduit TOUS les mécanismes de FT.tsx (GPS, horaire, stand-by, ressort,
// tunnel, replay) adaptés à l'axe horizontal : scrollLeft = dist * pxPerKm.
// ============================================================================

const PX_PER_KM     = 60;
const V_MAX_AXIS    = 300;
const CHART_H       = 230;
const MARGIN        = { top: 16, right: 28, bottom: 88, left: 44 };
const PIN_X_FRACTION = 0.15;
// Réserve à droite pour la moitié du plus long libellé de gare, qui déborde de
// son point (libellés centrés). « BARCELONA SANTS » en 11 px gras ≈ 110 px de
// large, soit ~55 px de débord ; on prend 70 px pour la marge de confort.
const LABEL_SAFE_RIGHT_PX = 70;
const DOT_R         = 5;
const SCROLL_EASE   = 0.12;   // lissage rAF (même valeur que FT_SCROLL_EASE)
const RUBBER_BAND_MS = 5000;  // délai avant ressort (ms)
const RESSORT_DUREE_MS = 1500; // 10/10 — durée du retour glissé (même valeur que FT.tsx)
const RELIEF_FLOOR_KMH = 10;  // plancher : le creux se pose au niveau ~10 km/h (mi-chemin 0–20)
const RELIEF_BAND_KMH  = 60;  // amplitude du relief en équivalent km/h (sommet ≈ floor + band)

// ─── Helpers PK ──────────────────────────────────────────────────────────────

function entryPk(e: FTEntry): number | null {
  if (typeof e.pk_internal === "number" && Number.isFinite(e.pk_internal)) return e.pk_internal;
  const v = parseFloat(String(e.pk ?? "").replace(",", "."));
  return Number.isFinite(v) ? v : null;
}

function displayPk(e: FTEntry): string {
  const net = ((e as any).network ?? "").trim();
  if (net === "RFN")  return String((e as any).pk_rfn  ?? e.pk ?? "");
  if (net === "LFP")  return String((e as any).pk_lfp  ?? e.pk ?? "");
  if (net === "ADIF") return String((e as any).pk_adif ?? e.pk ?? "");
  return String(e.pk ?? "");
}

// (Format 2026) `parseHora` / `fmtMin` supprimés : ils ne servaient qu'à
// reconstituer l'arrivée par soustraction (`hora − com`) — l'arrivée est
// désormais une donnée directe (`arrivee`).
function normName(s: string): string {
  return s.toLowerCase().replace(/ /g, " ").replace(/[-–]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
function fuzzyMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a) || a.includes(b) || b.includes(a);
}

// ─── Type interne ─────────────────────────────────────────────────────────────

type Pt = {
  dist: number;
  v: number | null;
  dep: string;
  pk: string;
  pkInternal: number | null;
  network: "ADIF" | "LFP" | "RFN" | null;
  csv: boolean;
  hora: string;
  arr: string | null;
  yellow: boolean;
  notes: string[];  // remarques rouges associées à ce point
  /** 15/12 (livrets V3) — type d'arrêt, null hors arrêt. AFFICHAGE SEULEMENT. */
  stopKind: "commercial" | "technique" | "mixte" | null;
  /** Arrêt mixte : fin de l'arrêt commercial (sinon null). */
  finCom: string | null;
  /** 18/12 — numéro du renvoi de bas de page du train (exposant après le nom). */
  renvoiNum: number | null;
};

// 15/12 — Surlignage arrondi des heures d'arrêt (jaune = commercial, vert =
// technique), mêmes teintes que la fiche verticale. Texte noir jour et nuit.
const HS_YELLOW = "#ffff00";
const HS_GREEN  = "#86efac";

type HsLine = { text: string; size: number; italic: boolean; bg: string };

/**
 * Empile des heures du bas vers le haut (1re = la plus basse, à `bottomY`) sans
 * que les surlignages se chevauchent. Renvoie les lignes positionnées et le haut
 * de la pile (pour poser les remarques rouges au-dessus).
 */
function stackHsLines(lines: HsLine[], bottomY: number) {
  const out: Array<HsLine & { y: number; top: number; bottom: number; w: number }> = [];
  let limit = Infinity; // le bas de la ligne suivante doit rester au-dessus
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    const descent = 0.2 * l.size + 1;
    const ascent = 0.75 * l.size + 1;
    const y = k === 0 ? bottomY : Math.floor(limit - 1 - descent);
    out.push({ ...l, y, top: y - ascent, bottom: y + descent, w: l.text.length * 0.58 * l.size + 6 });
    limit = y - ascent;
  }
  return { lines: out, top: out.length ? out[out.length - 1].top : bottomY };
}

// ─── Composant ────────────────────────────────────────────────────────────────

export default function FTHorizontal() {
  // ── Train + parcours ──────────────────────────────────────────────────────
  const [trainNumber, setTrainNumber] = useState<number | null>(null);
  useEffect(() => {
    const h = (e: any) => {
      const raw = e?.detail?.trainNumber;
      const n = typeof raw === "number" ? raw : parseInt(raw, 10);
      if (!isNaN(n)) setTrainNumber(n);
    };
    window.addEventListener("lim:train",        h as EventListener);
    window.addEventListener("lim:train-change", h as EventListener);
    return () => {
      window.removeEventListener("lim:train",        h as EventListener);
      window.removeEventListener("lim:train-change", h as EventListener);
    };
  }, []);

  // routeStart/routeEnd dérivés du normalisé (stable en replay/démo/normal)
  // lim:parsed n'est PAS utilisé : en replay, il rejoue l'origenDestino du PDF original
  // (potentiellement partiel), ce qui tronquerait la section française à tort.
  const routeStart = getTrainOrigine(trainNumber)  ?? "";
  const routeEnd   = getTrainDestination(trainNumber) ?? "";

  // ── Mode horizontal actif ─────────────────────────────────────────────────
  const [ftScrollMode, setFtScrollMode] = useState<"vertical" | "horizontal">(() => {
    try { return localStorage.getItem("lim:ft-scroll-mode") === "horizontal" ? "horizontal" : "vertical"; }
    catch { return "vertical"; }
  });
  useEffect(() => {
    const h = (e: Event) => {
      const m = (e as CustomEvent).detail?.mode;
      if (m === "vertical" || m === "horizontal") setFtScrollMode(m);
    };
    window.addEventListener("lim:ft-scroll-mode", h as EventListener);
    return () => window.removeEventListener("lim:ft-scroll-mode", h as EventListener);
  }, []);
  const active = ftScrollMode === "horizontal";

  // ── Points de la ligne (ordre de parcours) ────────────────────────────────
  // ⚠️ 13/08 : sens issu du normalisé (plus de parité) et PLUS d'inversion —
  // les deux tables sont stockées dans l'ordre de parcours. L'ancienne parité
  // affichait 9711/9713/9715 (impairs mais nordSud) à contre-sens en horizontal.
  const isOdd = trainNumber === null ? null : isTrainSudNord(trainNumber);
  const points: Pt[] = useMemo(() => {
    if (isOdd === null) return [];
    const oriented: FTEntry[] = getFtEntriesOriented(trainNumber!);

    let first = 0, last = oriented.length - 1;
    if (routeStart && routeEnd) {
      const ns = normName(routeStart), ne = normName(routeEnd);
      const sc: number[] = [], ec: number[] = [];
      for (let i = 0; i < oriented.length; i++) {
        const e = oriented[i];
        if (e.isNoteOnly) continue;
        const d = (e.dependencia || "").trim(); if (!d) continue;
        const nd = normName(d);
        if (fuzzyMatch(nd, ns)) sc.push(i);
        if (fuzzyMatch(nd, ne)) ec.push(i);
      }
      if (sc.length && ec.length) {
        const s = Math.min(...sc), en = Math.max(...ec);
        first = Math.min(s, en); last = Math.max(s, en);
      }
    }
    const entries = oriented.slice(first, last + 1);

    // pk0 = PK du premier point valide (non-noteOnly avec PK connu)
    const firstValid = entries.find(e => !e.isNoteOnly && entryPk(e) != null);
    if (!firstValid) return [];
    const pk0 = entryPk(firstValid)!;

    // Compte les points valides pour la logique yellow (premier / dernier)
    const validCount = entries.filter(e => !e.isNoteOnly && entryPk(e) != null).length;

    // Parcours unique : collecte des remarques rouges des isNoteOnly en attente,
    // puis association au premier point valide suivant.
    let curV: number | null = null;
    let validIdx = 0;
    let pendingNotes: string[] = [];
    const out: Pt[] = [];

    for (const e of entries) {
      // Entrée non-valide (noteOnly ou sans PK) : on collecte ses notes et on passe
      if (e.isNoteOnly || entryPk(e) == null) {
        const rowNotes: string[] = [];
        if (e.note)                 rowNotes.push(e.note);
        if (Array.isArray(e.notes)) rowNotes.push(...e.notes);
        if (rowNotes.length > 0) {
          // ⚠️ 13/08 : le tableau n'est PLUS JAMAIS renversé (ordre de parcours
          // dans les deux sens). L'ancien cas spécial `!isOdd` compensait le
          // `.reverse()` des trains pairs — il attacherait aujourd'hui la note à
          // la MAUVAISE gare. La note précède désormais toujours sa gare dans
          // l'array → on accumule pour la prochaine gare, dans les deux sens.
          pendingNotes.push(...rowNotes);
        }
        continue;
      }

      const pk = entryPk(e)!;
      if (typeof e.vmax === "number" && Number.isFinite(e.vmax)) curV = e.vmax;
      // ⚠️ CORRIGÉ le 14/08 — (Format 2026) trois heures EXPLICITES.
      // Ce bloc lisait encore `e.hora` / `e.com` / `e.tecn`, champs que
      // l'adaptateur 2026 ne remplit PLUS depuis le retrait du pont (11/08) :
      // plus AUCUNE heure ni pastille jaune ne s'affichait en mode horizontal
      // (constat utilisateur du 14/08 sur le 39819).
      const arrTxt  = (((e as any).arrivee ?? "") as string).trim();
      const passTxt = (((e as any).passage ?? "") as string).trim();
      const depTxt  = (((e as any).depart ?? "") as string).trim();
      // Heure principale : départ, sinon passage, sinon arrivée (le terminus
      // n'a qu'une arrivée) — même règle que la fiche verticale.
      const hora = depTxt || passTxt || arrTxt;
      // Arrivée affichée en petit AU-DESSUS, seulement quand elle ne fait pas
      // déjà office d'heure principale (gares d'arrêt avec arrivée + départ).
      const arr  = arrTxt && hora !== arrTxt ? arrTxt : null;
      // Arrêt (pastille jaune) — règle 2026 : une arrivée et/ou un départ.
      const isStop2026 = arrTxt !== "" || depTxt !== "";
      const net  = ((e as any).network ?? null) as string | null;

      // Notes propres à cette entrée + notes isNoteOnly en attente
      const ownNotes: string[] = [];
      if (e.note)                 ownNotes.push(e.note);
      if (Array.isArray(e.notes)) ownNotes.push(...e.notes);

      out.push({
        dist:       Math.abs(pk - pk0),
        v:          curV,
        dep:        (e.dependencia ?? "").trim(),
        pk:         displayPk(e),
        pkInternal: entryPk(e),
        network:    net === "ADIF" || net === "LFP" || net === "RFN" ? net : null,
        csv:        !!(e as any).csv,
        hora,
        arr,
        yellow:     validIdx === 0 || validIdx === validCount - 1 || isStop2026,
        notes:      [...pendingNotes, ...ownNotes],
        stopKind:   !isStop2026
          ? null
          : (e as any).typeArret === "technique"
            ? "technique"
            : (e as any).typeArret === "mixte" && (e as any).finCommercial
              ? "mixte"
              : "commercial",
        renvoiNum:  typeof (e as any).renvoiNum === "number" ? (e as any).renvoiNum : null,
        finCom:     isStop2026 && (e as any).typeArret === "mixte"
          ? (((e as any).finCommercial ?? "") as string).trim() || null
          : null,
      });

      pendingNotes = [];
      validIdx++;
    }
    return out;
  }, [isOdd, trainNumber]);

  // ── Bandes de tunnel (pkInternal → dist) pour repère visuel sur la voie ────
  const tunnelBands = useMemo(() => {
    if (points.length < 2 || points[0].pkInternal == null) return [] as { id: string; lo: number; hi: number }[];
    const pk0 = points[0].pkInternal;
    const pkLast = points[points.length - 1].pkInternal;
    if (pkLast == null) return [];
    const increasing = pkLast > pk0;
    // dist SIGNÉE (pas abs) : un tunnel qui chevauche le départ est clampé à 0 au rendu
    const toDist = (pk: number) => (increasing ? pk - pk0 : pk0 - pk);
    return TUNNEL_ZONES_PKINTERNAL.map(z => {
      const dA = toDist(z.pkIntMin);
      const dB = toDist(z.pkIntMax);
      return { id: z.id, lo: Math.min(dA, dB), hi: Math.max(dA, dB) };
    });
  }, [points]);

  // ── Tableau TDPoint pour le hook ─────────────────────────────────────────
  const tdPoints = useMemo<TDPoint[]>(() => points.map(p => ({
    dist:      p.dist,
    pkInternal: p.pkInternal,
    network:   p.network,
    hora:      p.hora,
    arr:       p.arr,
  })), [points]);

  // ── Moteur de position (hook partagé) ─────────────────────────────────────
  const trainDist = useTrainDist(tdPoints, active);

  // 27/10 — Position du train pour le menu Paramètres → Tunnels (lib/trainPosition) :
  // dist (km depuis l'origine) reconvertie en pk_internal, inverse de tunnelBands.
  const trainPkStateRef = useRef({ dist: trainDist.dist, auto: trainDist.autoScrollEnabled, points });
  trainPkStateRef.current = { dist: trainDist.dist, auto: trainDist.autoScrollEnabled, points };
  useEffect(() => registerTrainPkProvider({
    isVisible: () => scrollDivRef.current?.offsetParent != null,
    getPkInternal: () => {
      const { dist, auto, points: pts } = trainPkStateRef.current;
      if (!auto || dist == null || pts.length < 2) return null;
      const pk0 = pts[0].pkInternal;
      const pkLast = pts[pts.length - 1].pkInternal;
      if (pk0 == null || pkLast == null) return null;
      return pkLast > pk0 ? pk0 + dist : pk0 - dist;
    },
  }), []);

  // ── Mesure de la boîte ───────────────────────────────────────────────────
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);

  // ⚠️ 14/08 — l'observateur est attaché PAR LA RÉFÉRENCE, pas dans un effet.
  // Le composant fait un retour anticipé tant qu'aucun train n'est chargé : au
  // premier montage la racine n'existe donc pas, et un effet aurait observé
  // `null` sans jamais réessayer. Une référence de rappel se déclenche à
  // l'instant précis où le nœud apparaît — ou disparaît.
  const measureRef = useRef<() => void>(() => {})
  // Mesure du conteneur : lit la taille RÉELLE du parent, jamais celle de la
  // fenêtre. Ignore toute mesure nulle (vue masquée par `display:none`).
  measureRef.current = () => {
    const parent = rootRef.current?.parentElement
    if (!parent) return
    const r = parent.getBoundingClientRect()
    if (r.width < 50 || r.height < 50) return
    const w = Math.max(0, Math.round(r.width) - 6)
    const h = Math.max(0, Math.round(r.height) - 6)
    setBox(prev => (prev && prev.w === w && prev.h === h ? prev : { w, h }))
  }
  const observerRef = useRef<ResizeObserver | null>(null)
  const observedRef = useRef<HTMLElement | null>(null)

  const attachObserver = React.useCallback(() => {
    const parent = rootRef.current?.parentElement ?? null
    if (parent === observedRef.current) return
    observerRef.current?.disconnect()
    observerRef.current = null
    observedRef.current = parent
    if (parent && typeof ResizeObserver !== "undefined") {
      const obs = new ResizeObserver(() => measureRef.current())
      obs.observe(parent)
      observerRef.current = obs
      measureRef.current()
    }
  }, [])

  const setRootNode = React.useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el
    attachObserver()
  }, [attachObserver])

  useEffect(() => () => { observerRef.current?.disconnect() }, [])

  // ⚠️ 14/08 — filet de sécurité : mesurer À CHAQUE RENDU, avant peinture.
  // L'observateur ci-dessus couvre les changements de taille « spontanés »
  // (rotation, pli du LTV), mais la bascule vertical→horizontal passe par un
  // `display` piloté depuis App : le composant se re-rend alors, et c'est ce
  // rendu-là qu'on veut saisir. `useLayoutEffect` s'exécute après le commit DOM
  // et avant la peinture, donc `getBoundingClientRect` renvoie déjà la taille
  // visible. Sans lui, l'échelle restait figée à sa valeur par défaut jusqu'à un
  // redimensionnement de fenêtre (constaté le 14/08 sur 39819).
  //
  // 🐛 CORRIGÉ le 19/08 — CE FILET S'AUTO-ALIMENTAIT. Écrit sans tableau de
  // dépendances, il mesurait et appelait `setBox` à CHAQUE rendu. Or `setBox`
  // provoque un rendu, qui rejoue l'effet, qui remesure : tant que la mesure se
  // stabilise du premier coup la chaîne s'arrête, mais dès qu'elle hésite d'un
  // pixel elle boucle. React abandonne alors au bout d'une cinquantaine de mises
  // à jour imbriquées et DÉMONTE l'arbre — écran tout blanc au passage en mode
  // horizontal. Trace : « Maximum update depth exceeded … at
  // FTHorizontal.measureRef.current … at commitHookLayoutEffects ».
  //   Symptôme INTERMITTENT par nature (selon que la mesure converge ou non), et
  //   PAS propre au portrait : mesuré le 19/08, la bascule tombait déjà à ~4
  //   images par seconde en paysage 1366×900 — le portrait n'a fait que pousser
  //   le phénomène au-delà du seuil de plantage.
  //
  // Le filet n'a de raison d'être qu'à l'instant où la vue DEVIENT visible.
  // Ensuite le ResizeObserver ci-dessus suffit, et lui est asynchrone donc
  // incapable de chaîner dans un même commit. On lui donne donc un BUDGET de
  // corrections synchrones, rechargé à chaque passage masqué → visible : la
  // terminaison est garantie par construction, quelle que soit la raison pour
  // laquelle la mesure hésite (ce « pourquoi » reste à regarder séparément).
  const budgetMesureRef = useRef(0)
  const etaitVisibleRef = useRef(false)
  React.useLayoutEffect(() => {
    const parent = rootRef.current?.parentElement
    if (!parent) return
    const r = parent.getBoundingClientRect()
    const visible = r.width >= 50 && r.height >= 50
    if (visible && !etaitVisibleRef.current) budgetMesureRef.current = 3
    etaitVisibleRef.current = visible
    if (!visible || budgetMesureRef.current <= 0) return
    const w = Math.max(0, Math.round(r.width) - 6)
    const h = Math.max(0, Math.round(r.height) - 6)
    // Tolérance d'un pixel : un arrondi ne doit ni consommer le budget ni
    // déclencher un rendu de plus.
    if (box && Math.abs(box.w - w) <= 1 && Math.abs(box.h - h) <= 1) return
    budgetMesureRef.current -= 1
    setBox({ w, h })
  })

  useEffect(() => {
    // ⚠️ CORRIGÉ le 14/08 — on mesure le CONTENEUR PARENT, plus la fenêtre.
    // L'ancien calcul (`window.innerWidth - left`) supposait que la vue allait
    // jusqu'au bord de l'écran : il annonçait ~1817 px là où le conteneur réel
    // en fait 1280, soit 40 % de trop. L'échelle « fit-to-width » en héritait et
    // le parcours débordait. Même défaut de principe que l'auto-mesure de
    // FTScrolling corrigée le matin même : une taille DÉDUITE de la fenêtre au
    // lieu d'être LUE sur l'élément qui la porte réellement.
    const measure = () => {
      const el = rootRef.current;
      const parent = el?.parentElement;
      if (!el || !parent) return;
      const r = parent.getBoundingClientRect();
      // ⚠️ Ne JAMAIS enregistrer une mesure nulle : la vue horizontale est
      // masquée par `display:none` tant qu'on est en vertical, et un élément
      // masqué mesure 0. Enregistrer ce 0 figeait l'échelle sur sa valeur par
      // défaut, et il fallait un redimensionnement de fenêtre pour s'en sortir.
      if (r.width < 50 || r.height < 50) return;
      setBox({
        w: Math.max(0, Math.round(r.width) - 6),
        h: Math.max(0, Math.round(r.height) - 6),
      });
    };
    const remeasure = () => { requestAnimationFrame(() => { measure(); window.setTimeout(measure, 120); }); };
    remeasure();
    window.addEventListener("resize", measure);
    window.addEventListener("lim:ft-scroll-mode",        remeasure as EventListener);
    window.addEventListener("lim:infos-ltv-fold-change", remeasure as EventListener);

    // ⚠️ 14/08 — observation CONTINUE du conteneur, en complément des événements
    // ci-dessus. Ceux-ci arrivent parfois AVANT que la bascule vertical→horizontal
    // n'ait pris effet : on mesurait alors un élément encore masqué (0 px) et
    // l'échelle restait bloquée. L'observateur, lui, se déclenche exactement
    // quand la taille change réellement — et couvre aussi le pli/dépli du LTV
    // et la rotation de l'iPad sans dépendre d'un événement particulier.
    attachObserver();

    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("lim:ft-scroll-mode",        remeasure as EventListener);
      window.removeEventListener("lim:infos-ltv-fold-change", remeasure as EventListener);
    };
  }, [trainNumber]);

  // ── Échelle px/km ─────────────────────────────────────────────────────────
  const [pxPerKm, setPxPerKm] = useState<number>(() => {
    try { const v = parseFloat(localStorage.getItem("lim:fth-scale") ?? String(PX_PER_KM)); return Number.isFinite(v) && v > 0 ? v : PX_PER_KM; } catch { return PX_PER_KM; }
  });
  useEffect(() => {
    const h = (e: Event) => { const v = (e as CustomEvent).detail?.pxPerKm; if (typeof v === "number" && v > 0) setPxPerKm(v); };
    window.addEventListener("lim:fth-scale", h as EventListener);
    return () => window.removeEventListener("lim:fth-scale", h as EventListener);
  }, []);

  // ── Fit-to-width : échelle EFFECTIVE ──────────────────────────────────────
  // Sur un parcours plus court que la largeur disponible, on étire l'échelle pour
  // le faire tenir sur tout l'écran ; on ne compresse jamais un parcours long, ni
  // n'écrase le réglage utilisateur (plancher). Purement dérivé, NON sauvegardé :
  // le slider et le localStorage gardent la valeur choisie ; le train suivant, s'il
  // est assez long, la retrouve. Pas de plafond (le plus court parcours réel de la
  // ligne, ~6,7 km, atterrit déjà dans la zone de confort).
  const routeLenKm = points.length ? points[points.length - 1].dist : 0;
  const effPxPerKm = useMemo(() => {
    if (!box || routeLenKm <= 0) return pxPerKm;

    // ⚠️ CORRIGÉ le 14/08 — la largeur utile part de la BARRE DE POSITION, pas
    // de la marge gauche : quand la fiche est au début, le premier point est
    // sous la barre (à PIN_X_FRACTION de la largeur), et le parcours se déploie
    // à sa DROITE. L'ancien calcul (`box.w - MARGIN.left - MARGIN.right`)
    // surestimait donc l'espace d'environ 46 % sur un iPad : l'échelle sortait
    // trop grande et un parcours court débordait à droite au lieu de tenir.
    // Constaté sur 38510 et 39819 (5,1 km), capture du 14/08.
    const pinX = Math.max(MARGIN.left + 8, box.w * PIN_X_FRACTION);

    // Marge de sécurité à droite : les libellés sont centrés sur leur point
    // (`text-anchor: middle`), donc la MOITIÉ du nom de la gare terminus dépasse
    // à droite de son tick. Sans cette réserve, « BARCELONA SANTS » serait
    // tronqué au bord de l'écran.
    const usable = box.w - pinX - MARGIN.right - LABEL_SAFE_RIGHT_PX;
    if (usable <= 0) return pxPerKm;
    return Math.max(pxPerKm, usable / routeLenKm);
  }, [pxPerKm, box, routeLenKm]);
  // Diffuse l'échelle EFFECTIVE à la barre horaire (FTHorizontalSchedule) pour qu'elle
  // conserve exactement la même largeur et les mêmes positions que le graphe.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("lim:fth-eff-scale", { detail: { pxPerKm: effPxPerKm } }));
  }, [effPxPerKm]);

  // ── Pli/dépli ────────────────────────────────────────────────────────────
  const [folded, setFolded] = useState(false);
  useEffect(() => {
    const h = (e: Event) => { const f = (e as CustomEvent).detail?.folded; if (typeof f === "boolean") setFolded(f); };
    window.addEventListener("lim:infos-ltv-fold-change", h as EventListener);
    return () => window.removeEventListener("lim:infos-ltv-fold-change", h as EventListener);
  }, []);
  // Dernière LTV ciblée par un clic (bascule replier/recadrer, cf. lib/ltvFold).
  const ltvZoneFocusRef = useRef<{ a: number; b: number } | null>(null);

  // ── LTV (Limitations Temporaires de Vitesse) ─────────────────────────────
  const [ltvRows, setLtvRows] = useState<Array<{ kmIni?: string; kmFin?: string; speed?: string; via?: string; observaciones?: string }>>([]);
  useEffect(() => {
    const h = (e: Event) => {
      const rows = (e as CustomEvent).detail?.rows;
      setLtvRows(Array.isArray(rows) ? rows : []);
    };
    window.addEventListener("ltv:parsed", h as EventListener);
    return () => window.removeEventListener("ltv:parsed", h as EventListener);
  }, []);

  const ltvSegments = useMemo(() => {
    type Seg = { distStart: number; distEnd: number; speed: number; pkA: number; pkB: number; voie: string };
    if (points.length === 0 || ltvRows.length === 0) return [] as Seg[];
    const pk0 = points[0].pkInternal;
    if (pk0 == null) return [] as Seg[];
    const raw: Seg[] = [];
    for (const row of ltvRows) {
      const pkA = parseFloat(String(row.kmIni ?? "").replace(",", "."));
      const pkB = parseFloat(String(row.kmFin ?? "").replace(",", "."));
      const spd = parseFloat(String(row.speed ?? ""));
      if (!Number.isFinite(pkA) || !Number.isFinite(pkB) || !Number.isFinite(spd)) continue;
      const dA = Math.abs(pkA - pk0), dB = Math.abs(pkB - pk0);
      // 18/10 — pkA/pkB doivent suivre l'ordre de distStart/distEnd. Les colonnes Km.Ini/Km.Fin
      // du document LTV suivent le sens de la VOIE (ex. voie II : 654,046 → 640,459), pas celui du
      // train : sans ce tri, les étiquettes PK des repères étaient inversées en sens PK croissant
      // (constaté par l'utilisateur sur le 9707 du 18/10, LTV 160 Llinars → La Sagrera).
      const [pkLo, pkHi] = dA <= dB ? [pkA, pkB] : [pkB, pkA];
      raw.push({ distStart: Math.min(dA, dB), distEnd: Math.max(dA, dB), speed: spd, pkA: pkLo, pkB: pkHi, voie: ltvVoies(row).label });
    }
    // ⚠️ 26/10 — Même plage ET même vitesse (voies différentes) → UNE entrée, voies
    // regroupées (« 80 v I-II »). Vitesses différentes sur la même plage → une entrée
    // PAR vitesse (avant : seule la plus restrictive était gardée, l'autre voie
    // disparaissait). La courbe prend toujours le minimum des LTV actives : inchangée.
    const groupes = new Map<string, { seg: Seg; voies: string[] }>();
    for (const seg of raw) {
      const key = `${seg.distStart.toFixed(3)}|${seg.distEnd.toFixed(3)}|${seg.speed}`;
      const ex = groupes.get(key);
      if (ex) ex.voies.push(seg.voie);
      else groupes.set(key, { seg: { ...seg }, voies: [seg.voie] });
    }
    return [...groupes.values()].map(({ seg, voies }) => ({ ...seg, voie: regrouperVoies(voies) }));
  }, [ltvRows, points]);

  // ── Mode BSL (28/11) ─────────────────────────────────────────────────────
  // Bouton BSL du bloc info (Infos.tsx) : désactivé par défaut, remis à zéro à chaque
  // nouveau train. Activé → la courbe affichée est la courbe de ligne PLAFONNÉE par les
  // paliers de src/data/bslSpeeds.ts (les LTV s'appliquent toujours par-dessus).
  const [bslMode, setBslMode] = useState<boolean>(() => (window as any).__limBsl === true);
  useEffect(() => {
    const h = (e: Event) => setBslMode((e as CustomEvent).detail?.bsl === true);
    window.addEventListener("lim:bsl-mode", h as EventListener);
    return () => window.removeEventListener("lim:bsl-mode", h as EventListener);
  }, []);

  const bslSegments = useMemo(() => {
    type Seg = { distStart: number; distEnd: number; speed: number; pkA: number; pkB: number };
    if (!bslMode || points.length === 0) return [] as Seg[];
    const pk0 = points[0].pkInternal;
    if (pk0 == null) return [] as Seg[];
    const out: Seg[] = [];
    for (const z of BSL_SPEEDS) {
      const dA = Math.abs(z.pkMin - pk0), dB = Math.abs(z.pkMax - pk0);
      const [pkLo, pkHi] = dA <= dB ? [z.pkMin, z.pkMax] : [z.pkMax, z.pkMin];
      out.push({ distStart: Math.min(dA, dB), distEnd: Math.max(dA, dB), speed: z.vmax, pkA: pkLo, pkB: pkHi });
    }
    return out;
  }, [bslMode, points]);

  // ── Clignotement stand-by ────────────────────────────────────────────────
  const [blinkOn, setBlinkOn] = useState(false);
  useEffect(() => {
    if (trainDist.standbyPointIndex === null) { setBlinkOn(false); return; }
    const id = window.setInterval(() => setBlinkOn(b => !b), 500);
    return () => window.clearInterval(id);
  }, [trainDist.standbyPointIndex]);

  // ── Refs scroll auto ─────────────────────────────────────────────────────
  const scrollDivRef            = useRef<HTMLDivElement | null>(null);
  const targetScrollLeftRef     = useRef(0);
  const displayScrollLeftRef    = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const isManualScrollRef       = useRef(false);
  const manualScrollTimerRef    = useRef<number | null>(null);
  // 10/10 — retour « ressort » en cours : point de départ et instant de départ. Pendant ce
  // retour, la boucle rAF suit une courbe en temps (ease in-out, RESSORT_DUREE_MS) au lieu
  // du lissage exponentiel, qui ramenait le train en une demi-seconde — comme en vertical.
  const ressortRef              = useRef<{ from: number; t0: number } | null>(null);
  const autoScrollEnabledRef    = useRef(false);

  useEffect(() => { autoScrollEnabledRef.current = trainDist.autoScrollEnabled; }, [trainDist.autoScrollEnabled]);

  // Cible de scroll : dist → scrollLeft
  const distRef = useRef<number | null>(null);
  useEffect(() => {
    if (trainDist.dist == null) return;
    distRef.current = trainDist.dist;
    targetScrollLeftRef.current = trainDist.dist * effPxPerKm;
  }, [trainDist.dist, effPxPerKm]);

  // Bascule vertical → horizontal : téléportation immédiate sur la position courante.
  // Tant que le bloc est en display:none il n'a aucune mise en page (clientWidth 0), donc
  // tout scrollLeft écrit pendant ce temps est ramené à 0. Sans ce snap, le lerp de la
  // boucle rAF ferait repartir le train de l'origine (Barcelone) vers sa vraie position.
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    const snap = () => {
      const div = scrollDivRef.current;
      const d   = distRef.current;
      if (!div || d == null) return;
      const target = d * effPxPerKm;
      targetScrollLeftRef.current     = target;
      displayScrollLeftRef.current    = target;
      isProgrammaticScrollRef.current = true;
      div.scrollLeft = target;
    };
    // 2 frames : la 1re rend le bloc visible, sa mise en page n'est exploitable qu'ensuite
    raf = requestAnimationFrame(() => { raf = requestAnimationFrame(snap); });
    return () => cancelAnimationFrame(raf);
  // au changement de `active` uniquement — dist est relu via distRef au moment du snap
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Téléportation immédiate si l'échelle change (slider OU ré-ajustement fit-to-width)
  useEffect(() => {
    if (trainDist.dist == null) return;
    const newTarget = trainDist.dist * effPxPerKm;
    targetScrollLeftRef.current  = newTarget;
    displayScrollLeftRef.current = newTarget;
    const div = scrollDivRef.current;
    if (div) { isProgrammaticScrollRef.current = true; div.scrollLeft = newTarget; }
  // intentionnellement : effPxPerKm seulement (pas trainDist.dist)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effPxPerKm]);

  // ── Boucle rAF — scroll épinglé ──────────────────────────────────────────
  useEffect(() => {
    let raf = 0;
    let running = true;

    const loop = () => {
      if (!running) return;
      const div = scrollDivRef.current;
      if (div && autoScrollEnabledRef.current && !isManualScrollRef.current) {
        const target = targetScrollLeftRef.current;
        const cur    = displayScrollLeftRef.current;
        const diff   = target - cur;
        const ressort = ressortRef.current;
        if (ressort) {
          // Retour glissé en temps (la cible peut bouger pendant le retour : on la relit).
          const k = Math.min(1, (performance.now() - ressort.t0) / RESSORT_DUREE_MS);
          const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
          displayScrollLeftRef.current = ressort.from + (target - ressort.from) * e;
          if (k >= 1) ressortRef.current = null;
        } else if (Math.abs(diff) > div.clientWidth * 1.5) {
          // Resync immédiat si saut énorme (changement de train, seek replay…)
          displayScrollLeftRef.current = target;
        } else {
          displayScrollLeftRef.current = cur + diff * SCROLL_EASE;
        }
        const newSL = Math.max(0, Math.round(displayScrollLeftRef.current));
        if (Math.abs(newSL - div.scrollLeft) > 0.5) {
          isProgrammaticScrollRef.current = true;
          div.scrollLeft = newSL;
        }
      }
      raf = requestAnimationFrame(loop);
    };

    raf = requestAnimationFrame(loop);
    return () => { running = false; cancelAnimationFrame(raf); };
  }, []); // une seule instance, pilotée par refs

  // ── Gestion scroll manuel (rubber band) ──────────────────────────────────
  const handleScroll = useCallback(() => {
    if (!autoScrollEnabledRef.current) return;
    if (isProgrammaticScrollRef.current) {
      isProgrammaticScrollRef.current = false;
      return;
    }
    // Scroll déclenché par l'utilisateur
    isManualScrollRef.current = true;
    ressortRef.current = null;   // un retour en cours est interrompu : l'utilisateur reprend la main
    if (manualScrollTimerRef.current != null) clearTimeout(manualScrollTimerRef.current);
    manualScrollTimerRef.current = window.setTimeout(() => {
      manualScrollTimerRef.current = null;
      if (trainDist.standbyPointIndex !== null) return; // stand-by : pas de ressort
      isManualScrollRef.current = false;
      // Resync displayScrollLeft pour reprendre depuis la position actuelle, en retour glissé
      const div = scrollDivRef.current;
      if (div) {
        displayScrollLeftRef.current = div.scrollLeft;
        ressortRef.current = { from: div.scrollLeft, t0: performance.now() };
      }
    }, RUBBER_BAND_MS);
  }, [trainDist.standbyPointIndex]);

  // ── Stand-by : clic sur un repère horaire ────────────────────────────────
  const handleChartClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!trainDist.autoScrollEnabled) return;
    const div  = scrollDivRef.current;
    const root = rootRef.current;
    if (!div || !root) return;

    const rootRect = root.getBoundingClientRect();
    // coordonnée X dans le système de la FT (distance depuis l'origine)
    const distClicked = (e.clientX - rootRect.left - pinXPxRef.current + div.scrollLeft) / effPxPerKm;

    // Filtre Y : tout le bloc qui clignote en stand-by (arrivée baseY−22 → pastille/tick →
    // PK et nom en position basse baseY+68). On accepte donc clic de baseY−28 à baseY+76.
    const clickY    = e.clientY - rootRect.top;
    const baseYpx   = MARGIN.top + chartHRef.current;
    if (clickY < baseYpx - 28 || clickY > baseYpx + 76) return;

    // Repère horaire le plus proche dans un rayon ±25px
    const thresholdKm = 25 / effPxPerKm;
    let nearestIdx: number | null = null;
    let nearestDelta = Infinity;
    for (let i = 0; i < points.length; i++) {
      if (!points[i].hora) continue;
      const delta = Math.abs(points[i].dist - distClicked);
      if (delta < nearestDelta && delta <= thresholdKm) { nearestDelta = delta; nearestIdx = i; }
    }
    if (nearestIdx === null) return;

    // Toggle stand-by
    if (trainDist.standbyPointIndex === nearestIdx) {
      // Sortie : ft:auto-scroll-change notifie useTrainDist + FT.tsx + TitleBar
      window.dispatchEvent(new CustomEvent("ft:auto-scroll-change", {
        detail: { enabled: true, standby: false, source: "fth:marker-tap-exit" },
      }));
    } else {
      trainDist.setStandbyByIndex(nearestIdx); // entrée / changement de point (ruban)
      // 23/10 — La fiche train (FT.tsx) doit verrouiller la MÊME ligne : à la reprise, le
      // recalage se fait sur la ligne choisie, pas sur la dernière ligne GPS. Constaté sur le
      // 97051 du 23/10 : stand-by posé ici sur Girona, reprise recalée par FT.tsx sur le
      // Bif. Girona-Mercaderies (09:34 au lieu de 09:36, retard figé 73 min au lieu de 71).
      // L'horizontal n'est qu'un AFFICHAGE : même règle que le clic sur une ligne en vertical.
      const p = points[nearestIdx];
      window.dispatchEvent(new CustomEvent("lim:standby-manual-horizontal", {
        detail: {
          pkInternal: p.pkInternal,
          dist: p.dist,
          hora: p.hora || null,
          change: trainDist.standbyPointIndex !== null,
        },
      }));
    }
  }, [trainDist, effPxPerKm, points]);

  // Refs pour les valeurs calculées au render (accessibles dans les callbacks)
  const pinXPxRef = useRef(MARGIN.left);
  const chartHRef = useRef(CHART_H);

  // ── Early return si pas de données ───────────────────────────────────────
  if (points.length < 2) {
    return (
      <div className="h-full flex items-center justify-center text-sm opacity-60">
        Fiche train horizontale — en attente d'un train…
      </div>
    );
  }

  // ── Calculs de rendu ─────────────────────────────────────────────────────
  const maxDist = points[points.length - 1].dist;
  const chartH  = box ? Math.max(60, box.h - MARGIN.top - MARGIN.bottom) : CHART_H;
  const totalH  = MARGIN.top + chartH + MARGIN.bottom;

  const pinXPx      = box ? Math.max(MARGIN.left + 8, box.w * PIN_X_FRACTION) : MARGIN.left;
  const paddingStart = Math.max(0, pinXPx - MARGIN.left);
  // paddingEnd : espace supplémentaire à droite pour que la dernière gare puisse
  // atteindre la barre de position (scrollLeft = maxDist × pxPerKm doit être
  // inférieur ou égal au scrollLeft maximum du div, soit rightW - clientWidth).
  const paddingEnd  = box ? Math.max(0, box.w - pinXPx - MARGIN.right) : 0;
  const totalW      = MARGIN.left + paddingStart + maxDist * effPxPerKm + paddingEnd + MARGIN.right;
  const x = (dist: number) => MARGIN.left + paddingStart + dist * effPxPerKm;
  // Bord droit du contenu réel (track + grid s'arrêtent ici, pas dans le padding)
  const contentRight = x(maxDist) + MARGIN.right;
  const y = (v: number)    => MARGIN.top  + (1 - v / V_MAX_AXIS) * chartH;
  const baseY = MARGIN.top + chartH;

  // Mise à jour des refs de rendu (utilisées dans les callbacks)
  pinXPxRef.current = pinXPx;
  chartHRef.current = chartH;

  // ── Silhouette de relief (profil en long) sous la courbe Vmax (#32) ──
  // elev normalisée sur la portion visible → bande au-dessus de la voie (forme seule).
  let reliefPath = "";
  {
    const pk0i = points[0].pkInternal;
    const pkLi = points[points.length - 1].pkInternal;
    if (pk0i != null && pkLi != null && LINE_PROFILE.length >= 2) {
      const profLo = LINE_PROFILE[0][0];
      const profHi = LINE_PROFILE[LINE_PROFILE.length - 1][0];
      // bornes visibles, clampées à la couverture réelle du profil
      const lo = Math.max(Math.min(pk0i, pkLi), profLo);
      const hi = Math.min(Math.max(pk0i, pkLi), profHi);
      // élévation interpolée à un pkInternal donné (extrémités → atteint le terminus pile)
      const elevAt = (pk: number): number => {
        if (pk <= profLo) return LINE_PROFILE[0][1];
        if (pk >= profHi) return LINE_PROFILE[LINE_PROFILE.length - 1][1];
        for (let i = 1; i < LINE_PROFILE.length; i++) {
          if (LINE_PROFILE[i][0] >= pk) {
            const a = LINE_PROFILE[i - 1], b = LINE_PROFILE[i];
            const t = (pk - a[0]) / (b[0] - a[0]);
            return a[1] + t * (b[1] - a[1]);
          }
        }
        return LINE_PROFILE[LINE_PROFILE.length - 1][1];
      };
      if (hi - lo > 1e-3) {
        // bornes interpolées + points internes du profil
        const raw: Array<{ pk: number; e: number }> = [{ pk: lo, e: elevAt(lo) }];
        for (const [pk, e] of LINE_PROFILE) if (pk > lo + 1e-6 && pk < hi - 1e-6) raw.push({ pk, e });
        raw.push({ pk: hi, e: elevAt(hi) });
        const samp = raw.map(r => ({ xPx: x(Math.abs(r.pk - pk0i)), e: r.e }));
        samp.sort((a, b) => a.xPx - b.xPx);
        let eMin = Infinity, eMax = -Infinity;
        for (const s of samp) { if (s.e < eMin) eMin = s.e; if (s.e > eMax) eMax = s.e; }
        const band = (RELIEF_BAND_KMH / V_MAX_AXIS) * chartH;
        const span = eMax - eMin || 1;
        // plancher : le creux ne touche pas le rail, il est posé au niveau ~10 km/h.
        const floorPx = (RELIEF_FLOOR_KMH / V_MAX_AXIS) * chartH;
        const yOf = (e: number) => baseY - floorPx - ((e - eMin) / span) * band;
        reliefPath = `M ${samp[0].xPx.toFixed(1)} ${baseY}`;
        for (const s of samp) reliefPath += ` L ${s.xPx.toFixed(1)} ${yOf(s.e).toFixed(1)}`;
        reliefPath += ` L ${samp[samp.length - 1].xPx.toFixed(1)} ${baseY} Z`;
      }
    }
  }

  // Courbe Vmax en escalier, avec intégration des limites LTV.
  // Calcule aussi les polygones de fond LTV (suivent la courbe effective → nesting correct)
  // et les rappels de vitesse aux fins de LTV.
  let speedPath = "";
  const ltvStartLabels:   Array<{ xPx: number; yPx: number; speed: number; pkA: number; pkB: number; voie: string }> = [];
  const ltvRestoreLabels: Array<{ xPx: number; yPx: number; speed: number; isLtv: boolean }> = [];
  // 28/11 — étiquettes de début des paliers BSL (en rouge, comme les notes de la fiche).
  const bslStartLabels:   Array<{ xPx: number; yPx: number; speed: number }> = [];
  const ltvFillPaths: string[] = [];
  {
    // isLtv : LTV (orange, fond, repères PK) ; isBsl : palier BSL (28/11) — plafonne la
    // courbe comme une LTV mais sans fond orange ni repère PK. Les deux se cumulent (minimum).
    interface SpEvt { dist: number; isLtv: boolean; isBsl?: boolean; ltvId?: number; isEnd?: boolean; ftV?: number; ltvV?: number; }
    const evts: SpEvt[] = [];
    for (const p of points) {
      if (p.v != null) evts.push({ dist: p.dist, isLtv: false, ftV: p.v });
    }
    for (let li = 0; li < ltvSegments.length; li++) {
      const ltv = ltvSegments[li];
      evts.push({ dist: ltv.distStart, isLtv: true, ltvId: li, isEnd: false, ltvV: ltv.speed });
      evts.push({ dist: ltv.distEnd,   isLtv: true, ltvId: li, isEnd: true });
    }
    for (let bi = 0; bi < bslSegments.length; bi++) {
      const b = bslSegments[bi];
      evts.push({ dist: b.distStart, isLtv: false, isBsl: true, ltvId: bi, isEnd: false, ltvV: b.speed });
      evts.push({ dist: b.distEnd,   isLtv: false, isBsl: true, ltvId: bi, isEnd: true });
    }
    // À distance égale : vitesse de ligne d'abord, puis LTV / BSL (le plafond s'applique
    // sur la nouvelle vitesse de ligne).
    evts.sort((a, b) => a.dist - b.dist || ((a.isLtv || a.isBsl) ? 1 : -1));
    let baseV: number | null = null;
    const activeLtv = new Map<number, number>();
    const activeBsl = new Map<number, number>();
    const effectV = () => {
      if (baseV == null) return null;
      let v = baseV;
      for (const s of activeLtv.values()) v = Math.min(v, s);
      for (const s of activeBsl.values()) v = Math.min(v, s);
      return v;
    };
    let prevV: number | null = null;
    // État pour le polygone de fond
    let fillActive = false;
    let fillPath = "";
    let fillPrevV: number | null = null;
    for (const evt of evts) {
      const prevLtvSize = activeLtv.size;
      const effectVBefore = effectV();
      if (evt.isBsl) {
        if (!evt.isEnd) activeBsl.set(evt.ltvId!, evt.ltvV!);
        else            activeBsl.delete(evt.ltvId!);
      } else if (!evt.isLtv) {
        baseV = evt.ftV!;
      } else if (!evt.isEnd) {
        activeLtv.set(evt.ltvId!, evt.ltvV!);
      } else {
        activeLtv.delete(evt.ltvId!);
      }
      const newV = effectV();
      const px = x(evt.dist);
      const wasLtvActive = prevLtvSize > 0;
      const nowLtvActive = activeLtv.size > 0;
      // Étiquette de début : à CHAQUE début de LTV, même si la vitesse effective ne
      // change pas (26/10 — ex. une 160 voie II qui démarre dans une 160 voie I),
      // avec la voie, à la hauteur de SA propre vitesse.
      if (evt.isLtv && !evt.isEnd) {
        const seg = ltvSegments[evt.ltvId!];
        ltvStartLabels.push({ xPx: px + 2, yPx: y(seg.speed), speed: seg.speed, pkA: seg.pkA, pkB: seg.pkB, voie: seg.voie });
      }
      // 28/11 — Étiquette de début de palier BSL, à la hauteur de SA vitesse.
      if (evt.isBsl && !evt.isEnd) {
        const seg = bslSegments[evt.ltvId!];
        bslStartLabels.push({ xPx: px + 2, yPx: y(seg.speed), speed: seg.speed });
      }
      // Étiquette de restauration : idem (fin de LTV OU de palier BSL)
      if ((evt.isLtv || evt.isBsl) && evt.isEnd && newV != null && newV !== effectVBefore)
        ltvRestoreLabels.push({ xPx: px + 2, yPx: y(newV), speed: newV, isLtv: nowLtvActive });
      // ── Courbe de vitesse ──
      if (newV !== prevV) {
        if (!speedPath) {
          if (newV != null) speedPath = `M ${px} ${y(newV)}`;
        } else {
          if (prevV != null) speedPath += ` L ${px} ${y(prevV)}`;
          if (newV != null)  speedPath += ` L ${px} ${y(newV)}`;
        }
        prevV = newV;
      }
      // ── Polygone de fond LTV ──
      // Le polygone suit la courbe effective : la zone imbriquée (ex. LTV 80 dans LTV 160)
      // remonte seulement jusqu'à y(80), pas jusqu'à y(160).
      if (!wasLtvActive && nowLtvActive && newV != null) {
        fillPath = `M ${px} ${baseY} L ${px} ${y(newV)}`;
        fillPrevV = newV;
        fillActive = true;
      } else if (wasLtvActive && !nowLtvActive) {
        if (fillActive) {
          if (fillPrevV != null) fillPath += ` L ${px} ${y(fillPrevV)}`;
          fillPath += ` L ${px} ${baseY} Z`;
          ltvFillPaths.push(fillPath);
          fillActive = false;
        }
      } else if (fillActive && newV != null && newV !== fillPrevV) {
        if (fillPrevV != null) fillPath += ` L ${px} ${y(fillPrevV)}`;
        fillPath += ` L ${px} ${y(newV)}`;
        fillPrevV = newV;
      }
    }
    if (speedPath && prevV != null) speedPath += ` L ${x(maxDist)} ${y(prevV)}`;
    if (fillActive && fillPrevV != null) {
      fillPath += ` L ${x(maxDist)} ${y(fillPrevV)} L ${x(maxDist)} ${baseY} Z`;
      ltvFillPaths.push(fillPath);
    }
  }

  // Ticks LTV précalculés pour deux passes de rendu :
  // 1re passe (dans la section LTV) : lignes seulement
  // 2e passe (après les gares)      : textes PK avec fond blanc, au-dessus de tout
  const _ltvSeen = new Set<string>();
  const ltvTicks = ltvSegments
    .flatMap((ltv, li) => [
      { xPx: x(ltv.distStart), pk: ltv.pkA, li },
      { xPx: x(ltv.distEnd),   pk: ltv.pkB, li },
    ])
    .sort((a, b) => a.xPx - b.xPx)
    .filter(tk => { const k = tk.pk.toFixed(1); if (_ltvSeen.has(k)) return false; _ltvSeen.add(k); return true; });

  // Étiquettes de vitesse
  const speedLabels: { x: number; y: number; v: number; csv: boolean }[] = [];
  let lastLabelV: number | null = null;
  let isFirstSpeedZone = true;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.v == null) continue;
    if (p.v !== lastLabelV) {
      let csv = false;
      if (!isFirstSpeedZone) {
        for (let j = i; j < points.length && points[j].v === p.v; j++) {
          if (points[j].csv) { csv = true; break; }
        }
      }
      // 26/10 — Vitesse de ligne masquée si, à son point de départ, une LTV plus
      // restrictive s'applique (elle n'est pas la vitesse en vigueur). À la fin de
      // la LTV, l'étiquette de restauration indique déjà la vitesse qui reprend.
      const sousLtv =
        ltvSegments.some((s) => p.dist >= s.distStart && p.dist < s.distEnd && s.speed < p.v!) ||
        // 28/11 — idem sous un palier BSL plus restrictif (l'étiquette BSL fait foi).
        bslSegments.some((s) => p.dist >= s.distStart && p.dist < s.distEnd && s.speed < p.v!);
      if (!sousLtv) speedLabels.push({ x: x(p.dist), y: y(p.v), v: p.v, csv });
      lastLabelV = p.v;
      isFirstSpeedZone = false;
    }
  }

  const vStep = folded ? 20 : 50;
  const ticks: number[] = [];
  for (let v = 0; v <= V_MAX_AXIS; v += vStep) ticks.push(v);

  const rightW = totalW - MARGIN.left;

  // Couleur de la barre de position
  const barStroke = trainDist.barColor === "green" ? "#22c55e" : "#ef4444";

  return (
    <div
      ref={setRootNode}
      className="ft-h-wrap"
      style={{
        position: "relative",
        width:  box ? box.w : "100%",
        height: box ? box.h : "100%",
        display: "flex",
        overflow: "hidden",
      }}
    >
      <style>{`
        .ft-h-wrap { background: transparent; }
        .ft-h-svg text { font-family: inherit; }
        .ft-h-grid { stroke: #00000022; stroke-width: 1; }
        .dark .ft-h-grid { stroke: #ffffff22; }
        .ft-h-axis-label { font-size: 10px; fill: #6b7280; }
        .ft-h-speed { fill: none; stroke: currentColor; stroke-width: 2; stroke-dasharray: 5 4; }
        .ft-h-vbox { fill: #e5e7eb; stroke: #00000033; stroke-width: 1; }
        .ft-h-vbox-csv { fill: #ffd9a3; stroke: #00000033; stroke-width: 1; }
        .ft-h-vlabel { font-size: 11px; font-weight: 700; fill: #111; text-anchor: middle; }
        .ft-h-track { stroke: currentColor; stroke-width: 2; }
        /* Graduations kilométriques — 14/08. À #33 elles plafonnaient à 1.61 de
           contraste le jour et 1.84 la nuit, soit le seuil du visible. La nuit
           reçoit plus que le jour : c'est là qu'elles disparaissaient, l'œil
           adapté à l'obscurité discriminant mal les faibles écarts.
           La longueur reste bornée aux repères de gare (5 px) pour ne pas
           inverser la hiérarchie : une gare prime sur un kilomètre. */
        .ft-h-kmtick { stroke: #00000066; stroke-width: 1.4; }
        .dark .ft-h-kmtick { stroke: #ffffff80; }
        .ft-h-tick { stroke: currentColor; stroke-width: 1.5; }
        /* 10/10 — heures agrandies de moitie (illisibles en cabine a 10 px) ; les PK
           restent a leur taille d'origine (essai a 15 px abandonne le jour meme). */
        .ft-h-pk { font-size: 10px; fill: currentColor; text-anchor: middle; }
        .ft-h-name { font-size: 11px; font-weight: 700; fill: currentColor; text-anchor: middle; }
        .ft-hs-dot { stroke: #333; stroke-width: 1.5; }
        .dark .ft-hs-dot { stroke: #ddd; }
        .ft-hs-dep { font-size: 15px; font-weight: 700; fill: currentColor; text-anchor: middle; }
        .ft-hs-arr { font-size: 12px; font-style: italic; fill: currentColor; opacity: 0.65; text-anchor: middle; }
        .ft-hs-standby { fill: #ef4444 !important; }
        /* 15/12 — Heure surlignée : pas de halo (il mangerait le fond), opacité pleine. */
        .ft-hs-dep.ft-hs-hl, .ft-hs-arr.ft-hs-hl,
        .dark .ft-hs-dep.ft-hs-hl, .dark .ft-hs-arr.ft-hs-hl { stroke: none; opacity: 1; }
        .ft-h-note { font-size: 9px; fill: #ef4444; text-anchor: middle; font-style: italic; }
        .ft-h-pk, .ft-h-name, .ft-hs-dep, .ft-hs-arr, .ft-h-note
          { paint-order: stroke fill; stroke: white; stroke-width: 3; stroke-linejoin: round; }
        .dark .ft-h-pk, .dark .ft-h-name, .dark .ft-hs-dep, .dark .ft-hs-arr, .dark .ft-h-note
          { stroke: #111827; }
        .ft-h-ltv-tick { stroke: #f97316; stroke-width: 1.5; }
        .ft-h-ltv-pk { font-size: 9px; fill: #f97316; text-anchor: middle; font-weight: 700; }
        .ft-h-ltv-vbox { fill: #fff7ed; stroke: #f97316; stroke-width: 1; }
        .ft-h-ltv-vlabel { font-size: 11px; font-weight: 700; fill: #ea580c; text-anchor: middle; }
        /* 28/11 — paliers BSL : rouge, comme les notes « MODE SR et BSL » de la fiche. */
        .ft-h-bsl-vbox { fill: #fef2f2; stroke: #dc2626; stroke-width: 1; }
        .ft-h-bsl-vlabel { font-size: 11px; font-weight: 700; fill: #dc2626; text-anchor: middle; }
        .ft-h-bsl-axis { font-size: 11px; font-weight: 800; fill: #dc2626; text-anchor: end; }
        .ft-h-relief { fill: rgb(150,150,150); fill-opacity: 0.11; stroke: rgb(150,150,150); stroke-opacity: 0.11; stroke-width: 1; }
        .dark .ft-h-relief { fill: rgb(205,205,205); fill-opacity: 0.13; stroke: rgb(205,205,205); stroke-opacity: 0.13; }
      `}</style>

      {/* ── Axe vitesse fixe ─────────────────────────────────────────────── */}
      <svg width={MARGIN.left} height={totalH} style={{ flexShrink: 0 }}>
        {ticks.map(v => (
          <text key={v} className="ft-h-axis-label" x={MARGIN.left - 6} y={y(v) + 3} textAnchor="end">{v}</text>
        ))}
        {/* 28/11 — repère : la courbe affichée est la courbe BSL */}
        {bslMode && (
          <text className="ft-h-bsl-axis" x={MARGIN.left - 6} y={MARGIN.top - 4}>BSL</text>
        )}
      </svg>

      {/* ── Overlay position : barre + TGV (non scrollable) ─────────────────
          ⚠️ 14/08 — CALQUE ARRIÈRE (demande utilisateur).
          Ce bloc était rendu EN DERNIER, donc au-dessus de tout : la silhouette
          masquait les heures et les noms de gare qui passaient sous elle.
          Il est maintenant rendu AVANT le graphique, en zIndex 0, le graphique
          étant remonté en zIndex 1. Ordre obtenu, de haut en bas :
            inscriptions (heures, noms, PK) > bandes de tunnel > barre + silhouette.
          Les bandes de tunnel étant semi-transparentes (alpha 0.22) et calées au
          pixel sur la silhouette (mêmes y = baseY−22 et hauteur 26), elles la
          TEINTENT au lieu de l'effacer : l'effet d'entrée en tunnel est conservé,
          le train passant désormais réellement dessous.
          Le profil en long reste dans le graphique, donc au-dessus de la
          silhouette : voile gris à 11 % jugé non gênant par l'utilisateur. */}
      {box && (() => {
        const barTop = MARGIN.top;
        const barBot = MARGIN.top + chartH;
        const iconX  = MARGIN.left;
        const iconW  = Math.max(0, pinXPx - MARGIN.left - 10);
        const iconH  = 26;
        const iconY  = barBot - iconH + 4;
        return (
          <div style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden", zIndex: 0 }}>
            <svg width={box.w} height={box.h} style={{ display: "block" }}>
              {/* Barre verticale de position (verte = GPS, rouge = horaire/standby) */}
              <line
                x1={pinXPx} y1={barTop} x2={pinXPx} y2={barBot}
                stroke={barStroke} strokeWidth="2" opacity="0.9"
              />
              {/* Pictogramme TGV 2N2 */}
              <image
                href={tgv2n2Url}
                x={iconX} y={iconY}
                width={iconW} height={iconH}
                preserveAspectRatio="xMidYMid meet"
              />
            </svg>
          </div>
        );
      })()}

      {/* ── Graphique scrollable ─────────────────────────────────────────── */}
      <div
        ref={scrollDivRef}
        id="ft-h-chart-scroll"
        style={{ flex: 1, overflowX: "auto", overflowY: "hidden", position: "relative", zIndex: 1 }}
        onScroll={handleScroll}
        onClick={handleChartClick}
      >
        <svg
          className="ft-h-svg"
          width={rightW}
          height={totalH}
          viewBox={`${MARGIN.left} 0 ${rightW} ${totalH}`}
        >
          {/* Grille vitesse */}
          {ticks.map(v => (
            <line key={v} className="ft-h-grid" x1={MARGIN.left} y1={y(v)} x2={contentRight} y2={y(v)} />
          ))}

          {/* Silhouette de relief (profil en long, #32) — derrière tout le reste */}
          {reliefPath && <path className="ft-h-relief" d={reliefPath} />}

          {/* Fond LTV orange — polygone suivant la courbe effective (nesting correct) */}
          {ltvFillPaths.map((d, i) => (
            <path key={`ltv-fill-${i}`} d={d} fill="#f97316" fillOpacity={0.1} stroke="none" />
          ))}

          {/* Courbe Vmax */}
          <path className="ft-h-speed" d={speedPath} />

          {/* Étiquettes de vitesse */}
          {speedLabels.map((s, i) => {
            const txt = String(s.v);
            const w = txt.length * 8 + 10, h = 16;
            const bx = s.x + 2, by = s.y - h - 2;
            return (
              <g key={i}>
                <rect x={bx} y={by} width={w} height={h} rx={3} className={s.csv ? "ft-h-vbox-csv" : "ft-h-vbox"} />
                <text className="ft-h-vlabel" x={bx + w / 2} y={by + h - 4}>{txt}</text>
              </g>
            );
          })}

          {/* Bandes de tunnel : fond gris léger sur la voie (le train "entre" dans le tunnel) */}
          {tunnelBands.filter(b => b.hi >= 0 && b.lo <= maxDist).map(b => {
            const xa = x(Math.max(0, b.lo));
            const xb = x(Math.min(maxDist, b.hi));
            return (
              <rect key={`tun-${b.id}`}
                x={xa} y={baseY - 22}
                width={Math.max(1, xb - xa)} height={26}
                fill="rgba(154,140,106,0.22)" pointerEvents="none" />
            );
          })}

          {/* Ligne de voie */}
          <line className="ft-h-track" x1={MARGIN.left} y1={baseY} x2={contentRight} y2={baseY} />

          {/* Graduation kilométrique */}
          {Array.from({ length: Math.floor(maxDist) + 1 }).map((_, km) => (
            <line key={km} className="ft-h-kmtick" x1={x(km)} y1={baseY - 5} x2={x(km)} y2={baseY + 3} />
          ))}

          {/* Repères LTV — 1re passe : lignes uniquement (ticks + pointillés).
              Les textes PK sont rendus après les gares pour passer au-dessus de tout. */}
          {ltvTicks.map((tk, ti) => {
            const low        = ti % 2 === 1;
            const tickBottom = low ? baseY + 38 : baseY + 5;
            const yTop       = y(ltvSegments[tk.li].speed);
            return (
              <g key={`ltv-lines-${ti}`}>
                <line x1={tk.xPx} y1={yTop} x2={tk.xPx} y2={baseY - 8}
                      stroke="#f97316" strokeWidth="1.5" strokeDasharray="3 3" />
                <line className="ft-h-ltv-tick" x1={tk.xPx} y1={baseY - 8} x2={tk.xPx} y2={tickBottom} />
              </g>
            );
          })}
          {/* 28/11 — Étiquettes de début des paliers BSL */}
          {bslStartLabels.map((lbl, i) => {
            const txt = String(lbl.speed);
            const lw = txt.length * 8 + 10, lh = 16;
            return (
              <g key={`bsl-sl-${i}`}>
                <rect x={lbl.xPx} y={lbl.yPx - lh - 2} width={lw} height={lh} rx={3} className="ft-h-bsl-vbox" />
                <text className="ft-h-bsl-vlabel" x={lbl.xPx + lw / 2} y={lbl.yPx - 6}>{txt}</text>
              </g>
            );
          })}
          {/* Étiquettes de vitesse LTV (début + restauration) */}
          {ltvStartLabels.map((lbl, i) => {
            const txt = lbl.voie ? `${lbl.speed} v ${lbl.voie}` : String(lbl.speed);
            const lw = txt.length * 8 + 10, lh = 16;
            return (
              <g
                key={`ltv-sl-${i}`}
                style={{ cursor: "pointer" }}
                onClick={() => onLtvZoneClick(folded, ltvZoneFocusRef, lbl.pkA, lbl.pkB)}
              >
                <title>Voir cette LTV dans le tableau (recliquer pour replier)</title>
                <rect x={lbl.xPx} y={lbl.yPx - lh - 2} width={lw} height={lh} rx={3} className="ft-h-ltv-vbox" />
                <text className="ft-h-ltv-vlabel" x={lbl.xPx + lw / 2} y={lbl.yPx - 6}>{txt}</text>
              </g>
            );
          })}
          {ltvRestoreLabels.map((lbl, i) => {
            const txt = String(lbl.speed);
            const lw = txt.length * 8 + 10, lh = 16;
            return (
              <g key={`ltv-rl-${i}`}>
                <rect x={lbl.xPx} y={lbl.yPx - lh - 2} width={lw} height={lh} rx={3} className={lbl.isLtv ? "ft-h-ltv-vbox" : "ft-h-vbox"} />
                <text x={lbl.xPx + lw / 2} y={lbl.yPx - 6} className={lbl.isLtv ? "ft-h-ltv-vlabel" : "ft-h-vlabel"}>{txt}</text>
              </g>
            );
          })}

          {/* Zone cliquable = toute la bande orange de chaque LTV (les plus étroites au-dessus) */}
          {ltvSegments
            .map((seg, i) => ({ seg, i, w: Math.abs(x(seg.distEnd) - x(seg.distStart)) }))
            .sort((a, b) => b.w - a.w)
            .map(({ seg, i, w }) => {
              const xL = Math.min(x(seg.distStart), x(seg.distEnd));
              const yTop = y(seg.speed);
              if (w <= 0 || baseY - yTop <= 0) return null;
              return (
                <rect
                  key={`ltv-hit-${i}`}
                  x={xL}
                  y={yTop}
                  width={w}
                  height={baseY - yTop}
                  fill="transparent"
                  style={{ cursor: "pointer" }}
                  onClick={() => onLtvZoneClick(folded, ltvZoneFocusRef, seg.pkA, seg.pkB)}
                >
                  <title>Voir cette LTV dans le tableau (recliquer pour replier)</title>
                </rect>
              );
            })}

          {/* Repères PK + gares + horaires */}
          {points.map((m, i) => {
            const low       = i % 2 === 1;
            const tickBottom = low ? baseY + 38 : baseY + 5;
            const yPk       = low ? baseY + 52  : baseY + 18;
            const yName     = low ? baseY + 68  : baseY + 34;
            const hasTimed  = !!m.hora;

            // Stand-by : clignotement en rouge
            const isStandby   = trainDist.standbyPointIndex === i;
            const showRed     = isStandby && blinkOn;
            const standbyFill = showRed ? "#ef4444" : undefined;

            // Remarques rouges : empilées au-dessus de l'heure (ou du tick si pas d'heure)
            // Y de base : -10 (hora) ou -5 (tick), puis +12 px par note en remontant
            // 15/12 — Arrêt : heures surlignées, empilées du bas vers le haut.
            // Départ (ou heure principale) en gras, arrivée en italique. Mixte :
            // départ de référence en vert, fin d'arrêt commercial en jaune.
            const stopStack = hasTimed && m.stopKind
              ? stackHsLines(
                  [
                    {
                      text: m.hora, size: 15, italic: false,
                      bg: m.stopKind === "commercial" ? HS_YELLOW : HS_GREEN,
                    },
                    ...(m.stopKind === "mixte" && m.finCom
                      ? [{ text: m.finCom, size: 15, italic: false, bg: HS_YELLOW }]
                      : []),
                    ...(m.arr
                      ? [{
                          text: m.arr, size: 12, italic: true,
                          bg: m.stopKind === "technique" ? HS_GREEN : HS_YELLOW,
                        }]
                      : []),
                  ],
                  baseY - 10,
                )
              : null;

            const noteBaseY = stopStack
              ? stopStack.top - 3                    // au-dessus de la pile d'heures
              : hasTimed
                ? (m.arr ? baseY - 34 : baseY - 22)  // au-dessus de arr ou hora
                : baseY - 17;                        // au-dessus du tick seul

            return (
              <g key={i}>
                <line
                  className="ft-h-tick"
                  x1={x(m.dist)} y1={baseY - 5}
                  x2={x(m.dist)} y2={tickBottom}
                  style={isStandby ? { stroke: blinkOn ? "#ef4444" : "currentColor" } : undefined}
                />
                {stopStack && (
                  <>
                    {stopStack.lines.map((l, li) => (
                      <g key={`hs-${li}`}>
                        <rect
                          x={x(m.dist) - l.w / 2}
                          y={l.top}
                          width={l.w}
                          height={l.bottom - l.top}
                          rx={4}
                          fill={l.bg}
                        />
                        <text
                          className={l.italic ? "ft-hs-arr ft-hs-hl" : "ft-hs-dep ft-hs-hl"}
                          x={x(m.dist)} y={l.y}
                          style={{ fill: standbyFill ?? "#000" }}
                        >
                          {l.text}
                        </text>
                      </g>
                    ))}
                    <circle
                      className="ft-hs-dot"
                      cx={x(m.dist)} cy={baseY} r={DOT_R}
                      fill={showRed ? "#ef4444" : m.stopKind === "technique" ? HS_GREEN : "#fde047"}
                    />
                  </>
                )}
                {hasTimed && !stopStack && (
                  <>
                    {m.arr && (
                      <text className="ft-hs-arr" x={x(m.dist)} y={baseY - 22}
                        style={{ fill: standbyFill }}>
                        {m.arr}
                      </text>
                    )}
                    <text
                      className="ft-hs-dep"
                      x={x(m.dist)} y={baseY - 10}
                      style={{ fill: standbyFill }}
                    >
                      {m.hora}
                    </text>
                    <circle
                      className="ft-hs-dot"
                      cx={x(m.dist)} cy={baseY} r={DOT_R}
                      fill={showRed ? "#ef4444" : m.yellow ? "#fde047" : "#ffffff"}
                    />
                  </>
                )}
                {/* Remarques rouges — empilées vers le haut */}
                {m.notes.map((note, ni) => (
                  <text
                    key={ni}
                    className="ft-h-note"
                    x={x(m.dist)}
                    y={noteBaseY - ni * 12}
                  >
                    {note}
                  </text>
                ))}
                <text className="ft-h-pk"   x={x(m.dist)} y={yPk}   style={{ fill: standbyFill }}>{m.pk}</text>
                <text className="ft-h-name" x={x(m.dist)} y={yName} style={{ fill: standbyFill }}>
                  {m.dep}
                  {/* 18/12 — renvoi de bas de page en exposant (livret V3). */}
                  {m.renvoiNum != null ? (
                    <tspan fontSize="8" dy="-4">{` (${m.renvoiNum})`}</tspan>
                  ) : null}
                </text>
              </g>
            );
          })}

          {/* Repères LTV — 2e passe : textes PK avec fond blanc.
              Rendus en dernier pour passer au-dessus des ticks de gare. */}
          {ltvTicks.map((tk, ti) => {
            const low  = ti % 2 === 1;
            const yPk  = low ? baseY + 52 : baseY + 18;
            const pkStr = tk.pk.toFixed(3);
            const pkW   = pkStr.length * 5.5 + 4;
            return (
              <g key={`ltv-pk-${ti}`}>
                <rect x={tk.xPx - pkW / 2} y={yPk - 9} width={pkW} height={11} fill="white" />
                <text className="ft-h-ltv-pk" x={tk.xPx} y={yPk}>{pkStr}</text>
              </g>
            );
          })}
        </svg>
      </div>

    </div>
  );
}
