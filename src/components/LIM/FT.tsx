// src/components/LIM/FT.tsx
import FTScrolling from "./FTScrolling"; // Ajouter cette ligne juste après les autres imports
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
// Bloc fiche train : les LIGNES viennent désormais du normalisé 2026 publié par
// l'éditeur (fichier embarqué), avec les mêmes signatures qu'avant.
import {
  getFtLignePair,
  getFtLigneImpair,
  isTrainSudNord,
} from "../../data/ligneFT2026.ft.adapter";
// CSV_ZONES reste pour l'instant issu de l'ancien module (donnée de ligne, pas
// de train) — à réévaluer, le 2026 portant déjà un booléen `csv` par ligne.
import { CSV_ZONES } from "../../data/ligneFT.normalized.adapter";
// 10/10 — s_km de chaque ligne de la fiche, calculé une fois par tableau (cf. rowSKmList).
const ROW_SKM_CACHE = new WeakMap<object, (number | null)[]>();
import type { FTEntry, CsvSens } from "../../data/ligneFT";
import { logTestEvent } from "../../lib/testLogger";
import { onLtvZoneClick } from "../../lib/ltvFold";
import { getFtFranceHhmm } from "../../data/ftFranceTimes"
import { tunnelZoneAt, tunnelZoneAtStrict, TUNNEL_ZONES_PKINTERNAL } from "../../data/tunnelZones"
import { registerTrainPkProvider } from "../../lib/trainPosition"
import { ltvVoies } from "../../lib/ltvVoie"
import { empiricalPkAtElapsed, isInEmpiricalZone } from "../../data/empiricalCurve"
import { networkFromSkm, sKmFromNetworkPk } from "../../lib/gpsPkEngine"

// Mise à l'échelle FT (#25) : PK numérique d'une entrée (pk_internal sinon champs PK / sit km).
function ftEntryPkNum(e: any): number | null {
  if (!e) return null;
  if (typeof e.pk_internal === "number" && Number.isFinite(e.pk_internal)) return e.pk_internal;
  for (const f of ["pk_internal", "pkInterne", "pkAdif", "pk_adif", "pk", "sitKm"]) {
    const v = parseFloat(String(e[f] ?? "").replace(",", "."));
    if (Number.isFinite(v) && v > 100) return v; // PK ligne ~616-805
  }
  return null;
}

/**
 * Heure portée par une ligne du normalisé 2026 : DÉPART, sinon PASSAGE, sinon ARRIVÉE.
 *
 * Équivalent exact de l'ancien champ `hora`, qui valait l'heure de départ dans
 * les gares d'arrêt et l'heure de passage ailleurs. `hora` n'est plus rempli
 * depuis le retrait du pont de compatibilité (11/08) : toute lecture directe de
 * `entry.hora` est donc muette et doit passer par ici.
 *
 * ⚠️ Ce n'est que le DÉFAUT. La bonne heure dépend de la question posée — un
 * recalage de delta à l'arrivée veut l'heure d'ARRIVÉE. Les sites d'appel
 * doivent être audités et différenciés au cas par cas.
 */
function horaFromEntry2026(e: any): string {
  return (
    [e?.depart, e?.passage, e?.arrivee]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .find((v) => v.length > 0) ?? ""
  );
}

// === Scroll « flèche épinglée » (#26) — réversible : false = ancien comportement
// (scroll ligne-par-ligne aligné sur la ligne de référence). true = la flèche
// (position continue du train) est épinglée à FT_PIN_FRACTION du viewport et
// c'est la fiche train qui défile dessous, en GPS comme en horaire.
const FT_PINNED_SCROLL = true;
const FT_PIN_FRACTION = 1 / 3; // épinglage à ~1/3 du haut de la zone visible
const FT_SCROLL_EASE = 0.12;   // lissage par frame (glisse vers la cible)

// === SCROLL INTELLIGENT — refonte du 15/08 ===================================
// « Scroll intelligent » = 3e sens du mot scroll dans LIM (ni le manuel, ni
// l'automatique) : garder sous les yeux la valeur d'une colonne (Bloc, Vmax,
// rampe, Radio, ETCS) quand la ligne qui la porte est sortie de l'écran.
//
// AVANT : la valeur restait dans le tableau, et le code cherchait une LIGNE
// D'ACCUEIL visible pour l'y réimprimer. Quatre bugs distincts sont nés de
// cette recherche (rang de ligne principale comparé à un index d'entrée, plage
// visible périmée, calcul dupliqué, tests de visibilité non stricts) — et deux
// colonnes sur cinq restaient cassées après correction, chacune sur son propre
// chemin de code.
//
// MAINTENANT : les cellules ne portent plus la valeur. Une COUCHE EN
// SURIMPRESSION la place au PK de son segment et la cale contre le bord haut de
// l'écran tant que le bas du segment ne la pousse pas dehors. Une seule règle,
// cinq colonnes, deux modes (avec et sans mise à l'échelle) :
//
//     haut = borne(hautDuSegment, hautZoneVisible, basDuSegment − hauteurÉtiquette)
//
// Il n'y a plus de ligne d'accueil, donc plus rien à rater : une valeur ne peut
// disparaître que si son segment lui-même est hors écran.
//
// Colonnes portées par la couche, avec l'indice de leur `td` dans les lignes du
// tableau (format 2026, 10 colonnes). L'indice est lu ICI et nulle part
// ailleurs : c'est la famille d'erreur qui a produit les bugs du 14/08.
const FT_LABEL_COLS = [
  { cle: "bloc", td: 0 },
  { cle: "vmax", td: 1 },
  { cle: "radio", td: 7 },
  { cle: "rampe", td: 8 },
  { cle: "etcs", td: 9 },
] as const;
type FtLabelCol = (typeof FT_LABEL_COLS)[number]["cle"];

// Lignes intermédiaires (`tr.ft-row-spacer`) : elles n'existaient que pour
// porter la Vmax sous une barre et la Radio d'un segment ≥ 2. La couche s'en
// charge désormais, elles seraient vides.
//   true  = supprimées. Sans effet visible EN MISE À L'ÉCHELLE : l'espace retiré
//           est automatiquement recompensé, `extra = max(0, eff × dist − hauteur
//           naturelle)` retombant sur la même hauteur de segment. Seule la fiche
//           NON mise à l'échelle se compacte réellement, aux changements de
//           segment (à valider à l'écran).
//   false = conservées mais vides (hauteur d'avant la refonte).
const FT_SUPPRIMER_LIGNES_INTERMEDIAIRES = true;

type GpsPosition = {
  lat: number;
  lon: number;
  accuracy?: number;
  pk?: number | null;
  s_km?: number | null;
  distance_m?: number | null;
  onLine?: boolean;
  timestamp?: number;
};

type ReferenceMode = "HORAIRE" | "GPS";

type StationArretState = {
  kind: "station" | "pleine-ligne"; // gare = recalage au départ ; pleine ligne = pas de recalage
  frozenSKm: number;
  frozenRowIndex: number | null; // null en pleine ligne (aucune heure de référence)
  frozenAccuracy: number;
  departureThresholdKm: number;
  firstMovementTime: number | null;
  // Heure d'HORLOGE (virtuelle en replay/démo, réelle en prod) du 1er mouvement,
  // utilisée pour recaler le delta au départ (≠ firstMovementTime qui sert au chrono interne).
  firstMovementClockMs?: number | null;
  prevSKm: number;
  consecutiveSteps: number;
  // 30/09 — horodatage du dernier pas de mouvement, pour re-dater un premier
  // mouvement fantome (cf. GPS_ARRET_FIRST_MOVE_STALE_MS).
  lastStepTs?: number | null;
  // 10/10 — debut de l'immobilite (horloge), pour ajouter la DUREE d'un arret de pleine
  // ligne au delta au redemarrage.
  stoppedAtMs?: number | null;
};

// Couleurs des LTV (inscription + traits) : cf. classes .ft-ltv-c0 à c5.
const LTV_COLOR_COUNT = 6;

type FtLtvRowForFtDisplay = {
  code?: string;
  section?: string;
  via?: string;
  kmIni?: string;
  kmFin?: string;
  speed?: string;
  motivo?: string;
  observaciones?: string;
};

type FTProps = {
  variant?: "classic" | "modern";
};

// ═══════════════════════════════════════════════════════════════════════════
// PK -> U : coordonnée unifiée MONOTONE le long du parcours.
//
// Les PK de réseau ne sont pas monotones — RFN 467→471 et LFP 0,8→44,4
// CROISSENT quand on avance, ADIF 752→621 DÉCROÎT. Toute comparaison de PK
// bruts se fait donc piéger aux frontières de réseau. U les recolle bout à
// bout : en territoire ADIF, U vaut exactement le PK.
//
// ⚠️ 21/08 — CES FONCTIONS ÉTAIENT ENFERMÉES dans la branche GPS du tick.
// Elles en sortent SANS AUCUNE MODIFICATION (fonctions pures, sans état) pour
// être réutilisables — voir `findNearestCommercialStopRowIndex`, qui comparait
// des PK bruts et ne trouvait donc JAMAIS Perpignan : le GPS y annonce un PK
// RFN (467,5) quand la fiche porte le PK interne (805,5), soit 338 km d'écart.
// Aucun arrêt ne pouvait s'y armer, donc aucun départ ne pouvait s'y détecter
// (constaté en ligne le 20/08 sur le 9715 : premier `gps:arret:armed` à
// Figueres seulement).
// ═══════════════════════════════════════════════════════════════════════════
const ADIF_LFP_ADIF = 752.4;
const ADIF_LFP_LFP = 44.4;
const LFP_RFN_LFP = 0.0;
const LFP_RFN_RFN = 473.3;

function guessNetFromPk(pk: number): "ADIF" | "LFP" | "RFN" {
  if (pk >= 600) return "ADIF";
  if (pk >= 200) return "RFN";
  return "LFP";
}

function pkToU(pk: number, net: "ADIF" | "LFP" | "RFN"): number {
  if (net === "ADIF") return pk;
  const uAtAdifLfp = ADIF_LFP_ADIF;
  if (net === "LFP") {
    // LFP décroît quand on avance : U augmente avec (44.4 - pk)
    return uAtAdifLfp + (ADIF_LFP_LFP - pk);
  }
  // RFN : on repart de U au point LFP=0 (= 752.4 + 44.4)
  const uAtLfpRfn = uAtAdifLfp + (ADIF_LFP_LFP - LFP_RFN_LFP);
  return uAtLfpRfn + (LFP_RFN_RFN - pk);
}

function parsePkNum(v: any): number | null {
  if (v == null) return null;
  const t = String(v).trim().replace(",", ".");
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** U d'une ligne de la fiche, en choisissant le PK du BON réseau. */
function getRowU(entry: any): number | null {
  if (!entry || entry.isNoteOnly) return null;
  const net = (entry.network as "ADIF" | "LFP" | "RFN" | null | undefined) ?? null;

  let pkCandidate: number | null = null;
  if (net === "LFP") pkCandidate = parsePkNum(entry.pk_lfp ?? entry.pk);
  else if (net === "RFN") pkCandidate = parsePkNum(entry.pk_rfn ?? entry.pk);
  else if (net === "ADIF") pkCandidate = parsePkNum(entry.pk_adif ?? entry.pk);
  else
    pkCandidate =
      parsePkNum(entry.pk_adif) ??
      parsePkNum(entry.pk_lfp) ??
      parsePkNum(entry.pk_rfn) ??
      parsePkNum(entry.pk);

  if (pkCandidate == null) return null;
  const netRow =
    net === "ADIF" || net === "LFP" || net === "RFN" ? net : guessNetFromPk(pkCandidate);
  return pkToU(pkCandidate, netRow);
}

/** 01/10 — sens de marche de la fiche en U : "SN" si U croît du 1er au dernier point. */
function routeDirection(entries: any[]): "SN" | "NS" | null {
  let first: number | null = null, last: number | null = null;
  for (let i = 0; i < entries.length; i++) { const u = getRowU(entries[i]); if (u != null) { first = u; break; } }
  for (let i = entries.length - 1; i >= 0; i--) { const u = getRowU(entries[i]); if (u != null) { last = u; break; } }
  if (first == null || last == null || first === last) return null;
  return last > first ? "SN" : "NS";
}

export default function FT({ variant = "classic" }: FTProps) {
  // ⚠️ 15/08 — La « plage de lignes visibles » (`visibleRows`) a DISPARU avec la
  // refonte du scroll intelligent (cf. FT_LABEL_COLS en tête de fichier). Elle
  // n'existait que pour désigner une ligne d'accueil, et publiait pour cela deux
  // numérotations incompatibles — rangs de lignes principales d'un côté, index
  // d'entrée `data-ft-row` de l'autre — dont le mélange a produit à lui seul
  // trois des quatre bugs du 14/08. La couche en surimpression se place au PK,
  // pas sur une ligne : plus de plage, plus de numérotations, plus de test de
  // visibilité. Ne pas la réintroduire.
  //
  // Position CONTENU continue du train (px absolus dans le tableau, = arrow Y +
  // scrollTop). Sert au scroll épinglé (#26). Renseignée par commitTrainPos.
  const trainContentYRef = React.useRef<number | null>(null);
  // Réf DOM de la flèche : en scroll épinglé, on pilote son `top` à 60 fps pour
  // qu'elle reste figée à 1/3 (et descende proprement en début/fin de parcours).
  const pinnedArrowRef = React.useRef<HTMLDivElement | null>(null);

  // ligne "active" quand on est en mode horaire (play)
  const [activeRowIndex, setActiveRowIndex] = useState<number>(0);

  // Mise à l'échelle FT (#25) : reçu de TitleBar (option + multiplicateur), live.
  // ⚠️ 15/08 — `multiplier` s'applique à la DENSITÉ DE RÉFÉRENCE (le plus grand
  // intervalle de la fiche remplit un écran), plus à la densité du segment le
  // plus contraint. 1× est donc le repère naturel, pas un minimum : en dessous
  // c'est plus compact, au-dessus plus étalé.
  // ⚠️ Aucune lecture de localStorage ici : la préférence appartient à TitleBar,
  // qui mémorise l'ÉCART AU SEUIL d'exactitude et non une valeur absolue. FT ne
  // fait que recevoir la valeur courante. `enabled` démarre à true (activée par
  // défaut depuis le 26/10), aligné sur l'état initial de la case dans TitleBar :
  // la case et l'état réel doivent concorder au chargement (correctif 14/08).
  const [ftScale, setFtScale] = useState<{ enabled: boolean; multiplier: number }>({
    enabled: true,
    multiplier: 1,
  });
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (!d) return;
      // ⚠️ À l'ACTIVATION, on oublie la dernière signature annoncée pour forcer
      // une réémission de `lim:ft-scale-exact`. L'évènement n'est sinon émis
      // qu'au CHANGEMENT de valeur : un auditeur qui arrive après coup — ou qui
      // a été remonté — n'apprendrait jamais le seuil, et le curseur resterait
      // sans légende. Constaté le 15/08 en instrumentant depuis la console.
      if (d.enabled) dernierMultExactRef.current = null;
      setFtScale({ enabled: !!d.enabled, multiplier: Number(d.multiplier) || 1 });
    };
    window.addEventListener("lim:ft-scale", h as EventListener);
    return () => window.removeEventListener("lim:ft-scale", h as EventListener);
  }, []);
  /**
   * Dernières bornes annoncées à TitleBar — seuil d'exactitude et point mort,
   * sous forme de signature « seuil|plancher » — pour n'émettre
   * `lim:ft-scale-exact` qu'au changement. L'effet de mesure tourne à chaque
   * reflow : sans ce garde, l'évènement partirait des dizaines de fois par
   * seconde.
   */
  const dernierMultExactRef = React.useRef<string | null>(null);

  // Pli des blocs INFOS/LTV. `folded` (TitleBar) : true = FT seule, false = déplié.
  //
  // ⚠️ 15/08 — LA MISE À L'ÉCHELLE N'Y EST PLUS CONDITIONNÉE. Elle était coupée
  // en mode déplié parce que la bande de fiche visible y est courte : l'étalement
  // n'y montrait « que de l'espace vide », donc ni Bloc, ni Vmax, ni rampe. C'est
  // exactement la panne que la couche en surimpression a supprimée — les cinq
  // valeurs sont désormais présentes même sans une seule ligne à l'écran, et les
  // graduations kilométriques restent comme témoin de vie. Même raisonnement que
  // pour l'ancien plafond de densité : la restriction protégeait d'un danger
  // disparu.
  //
  // Le pli reste en DÉPENDANCE de l'effet de mesure : il change la hauteur
  // visible, donc la densité de référence, donc le seuil d'exactitude et les
  // bornes du curseur. Tout se recalibre à chaque pli/dépli.
  const [infosLtvFolded, setInfosLtvFolded] = useState(false);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d && typeof d.folded === "boolean") setInfosLtvFolded(d.folded);
    };
    window.addEventListener("lim:infos-ltv-fold-change", h as EventListener);
    return () =>
      window.removeEventListener("lim:infos-ltv-fold-change", h as EventListener);
  }, []);
  // Dernière LTV ciblée par un clic (pour la bascule replier/recadrer, cf. lib/ltvFold).
  const ltvZoneFocusRef = React.useRef<{ a: number; b: number } | null>(null);

  // source de référence pour la ligne active : horaire ou GPS
  const [referenceMode, setReferenceMode] = useState<ReferenceMode>("HORAIRE");

  // ligne actuellement sélectionnée pour le recalage manuel
  const [selectedRowIndex, setSelectedRowIndex] = useState<number | null>(null);

  // mode test (active les overlays de debug FT)
  const [testModeEnabled, setTestModeEnabled] = useState(false);

  // État GPS pour l'UI (couleur de l'indicateur de position)
  type GpsStateUi = "RED" | "ORANGE" | "GREEN" | "ARRET";
  const [gpsStateUi, setGpsStateUi] = useState<GpsStateUi>("RED");

  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<any>;
      const s = ce?.detail?.state as GpsStateUi | undefined;

      if (s === "RED" || s === "ORANGE" || s === "GREEN" || s === "ARRET") {
        setGpsStateUi(s);
        // 08/11 — ce handler ne décide PLUS du mode de référence (HORAIRE/GPS) : il colorait la
        // pastille ET remettait GPS d'après l'état BRUT émis, pendant que le contrôle principal
        // (état EFFECTIF) remettait HORAIRE une seconde plus tard — 214 bascules GPS→HORAIRE dans
        // le journal du 9709 du 08/11, en phases ORANGE. Le mode est décidé aux deux seuls
        // endroits qui travaillent sur l'état effectif (contrôle par position + chien de garde),
        // tous deux en bornes STRICTES de tunnel depuis le 08/11 (décision du 01/10 généralisée).
      }
    };

    window.addEventListener("lim:gps-state", handler as EventListener);
    return () => {
      window.removeEventListener("lim:gps-state", handler as EventListener);
    };
  }, []);


  /**
   * ── SCROLL INTELLIGENT : la couche en surimpression ────────────────────────
   *
   * Une étiquette = la valeur d'une colonne pour UN segment, posée en absolu
   * dans le repère de `.ft-body-scroll` (donc elle défile avec la fiche, comme
   * les bandes de notes et les bandes LTV).
   *
   * Deux temps, volontairement séparés :
   *  - `recalculerEtiquettes` mesure la GÉOMÉTRIE (haut/bas du segment, colonne)
   *    et publie la liste. Ne dépend PAS du défilement, donc appelé seulement
   *    quand la mise en page bouge.
   *  - `majEtiquettes` ne fait que le CALAGE VERTICAL, en écriture DOM directe,
   *    à 60 fps. Jamais d'état React ici : la FT entière serait re-rendue à
   *    chaque image de défilement.
   */
  type FtLabel = {
    col: FtLabelCol;
    valeur: string;
    /** Bornes du segment, en px dans le repère de `.ft-body-scroll`. */
    haut: number;
    bas: number;
    left: number;
    width: number;
  };
  const [ftLabels, setFtLabels] = useState<FtLabel[]>([]);

  /**
   * Emprise horizontale REELLE des colonnes Vmax et KM, dans le repere du
   * conteneur defilant (celui ou l'indicateur de position est place en absolu).
   *
   * ⚠️ 19/08 — POURQUOI CET ETAT EXISTE. L'indicateur de position etait cale
   * en POURCENTAGES ECRITS EN DUR (`left: 18%`, soit 9 % de Bloc + 9 % de Vmax
   * en paysage). Cette dependance implicite a lache DEUX FOIS :
   *   - le 13/08, quand les largeurs declaraient onze colonnes pour dix ;
   *   - le 19/08, quand le mode portrait a re-budgete les largeurs.
   * A chaque fois on avait corrige les largeurs sans supprimer la dependance.
   * L'indicateur lit desormais la geometrie au lieu de la deviner : plus aucune
   * valeur a tenir a jour, dans aucune orientation.
   */
  const [ftIndicCols, setFtIndicCols] = useState<{
    vmax: { left: number; width: number };
    km: { left: number; width: number };
  } | null>(null);
  const ftLabelsRef = React.useRef<FtLabel[]>(ftLabels);
  ftLabelsRef.current = ftLabels;
  /** Nœuds DOM des étiquettes, dans l'ordre de `ftLabels`. */
  const labelNodesRef = React.useRef<Array<HTMLDivElement | null>>([]);
  /**
   * Segments à étiqueter, alimentés au rendu (cf. « DESCRIPTEURS DE SEGMENTS »).
   * En `ref` et non en état : c'est une donnée dérivée du rendu courant, la
   * relire ici évite d'ajouter cinq dépendances à l'effet de mesure.
   */
  type FtLabelSeg = {
    valeur: string;
    /** Index d'entrée (`data-ft-row`) de la ligne qui ouvre le segment. */
    ligneDebut: number;
    /** Le segment commence SOUS la barre de séparation portée par cette ligne. */
    sousBarre: boolean;
  };
  const scrollSegmentsRef = React.useRef<Record<FtLabelCol, FtLabelSeg[]>>({
    bloc: [],
    vmax: [],
    radio: [],
    rampe: [],
    etcs: [],
  });
  /**
   * Plages verticales du surlignage orange des zones CSV (colonne Vmax).
   * ⚠️ Nécessaire uniquement en THÈME SOMBRE : la cellule orange y force son
   * texte en noir (`.dark .ft-v-cell.ft-v-csv-full`), règle qu'une étiquette
   * posée AU-DESSUS de la cellule n'hérite pas. Comme l'étiquette se déplace à
   * l'intérieur de son segment, elle peut entrer et sortir de l'orange sans que
   * rien ne change dans le DOM : c'est donc au calage 60 fps de trancher.
   */
  const orangeRangesRef = React.useRef<Array<[number, number]>>([]);
  /** Dernier `scrollTop` calé — évite de réécrire 30 styles pour rien. */
  const dernierCalageRef = React.useRef<number>(-1);

  /**
   * Calage vertical des étiquettes. LA règle du scroll intelligent, et la seule.
   *
   *     haut = borne(hautDuSegment, hautZoneVisible, basDuSegment − hauteur)
   *
   * L'étiquette défile avec la fiche tant que le haut de son segment est à
   * l'écran, se colle au bord supérieur dès qu'il est passé dessus, puis se
   * fait pousser dehors par le bas de son propre segment — ce qui cède la place
   * à celle du segment suivant sans qu'aucune des deux n'ait à savoir que
   * l'autre existe.
   */
  const majEtiquettes = React.useCallback((forcer = false) => {
    const c = scrollContainerRef.current;
    if (!c) return;
    const scrollTop = c.scrollTop;
    if (!forcer && scrollTop === dernierCalageRef.current) return;
    dernierCalageRef.current = scrollTop;

    const labels = ftLabelsRef.current;
    if (labels.length === 0) return;
    const noeuds = labelNodesRef.current;
    const oranges = orangeRangesRef.current;

    // ⚠️ LECTURES D'ABORD, ÉCRITURES ENSUITE. Lire `offsetHeight` juste après
    // avoir écrit un `top` force le navigateur à recalculer la mise en page —
    // une fois par étiquette, soit une trentaine de recalculs par image. Séparer
    // les deux phases n'en laisse qu'un seul.
    const hauteurs: number[] = new Array(labels.length);
    for (let k = 0; k < labels.length; k++) {
      hauteurs[k] = noeuds[k]?.offsetHeight ?? 0;
    }

    for (let k = 0; k < labels.length; k++) {
      const el = noeuds[k];
      if (!el) continue;
      const L = labels[k];
      const h = hauteurs[k];

      // borne(...) : jamais au-dessus du haut du segment, jamais plus bas que ce
      // que son bas autorise. Si le segment est plus court que l'étiquette, le
      // haut l'emporte — mieux vaut déborder d'un segment que disparaître.
      let top = Math.min(scrollTop, L.bas - h);
      if (top < L.haut) top = L.haut;
      el.style.top = `${Math.round(top)}px`;

      if (L.col === "vmax") {
        const milieu = top + h / 2;
        let surOrange = false;
        for (const [a, b] of oranges) {
          if (milieu >= a && milieu <= b) {
            surOrange = true;
            break;
          }
        }
        el.classList.toggle("ft-label-sur-orange", surOrange);
      }
    }
  }, []);

  /**
   * Mesure la géométrie des étiquettes et publie la liste.
   *
   * ⚠️ À appeler APRÈS l'effet de mise à l'échelle (#25) : c'est lui qui pose la
   * hauteur des lignes d'espacement, donc les `offsetTop` d'avant sont faux. Le
   * cas était déjà la cause d'une partie des colonnes vides du 14/08.
   */
  const recalculerEtiquettes = React.useCallback(() => {
    const table = document.querySelector<HTMLElement>(
      ".ft-body-scroll table.ft-table"
    );
    if (!table) return;

    // 1) Ancres verticales : haut et centre de chaque ligne principale.
    // Le CENTRE est l'ancre kilométrique de la ligne (elle représente un POINT),
    // et c'est aussi exactement là que sont dessinées les barres de séparation
    // (`top: 50%`) — un segment ouvert « sous la barre » commence donc au centre
    // de sa ligne d'ouverture, ni avant ni après.
    const hautParLigne = new Map<number, number>();
    const centreParLigne = new Map<number, number>();
    const rowEls = table.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main");
    for (const tr of Array.from(rowEls)) {
      const idx = Number(tr.getAttribute("data-ft-row"));
      if (!Number.isFinite(idx)) continue;
      hautParLigne.set(idx, tr.offsetTop);
      centreParLigne.set(idx, tr.offsetTop + tr.offsetHeight / 2);
    }
    if (hautParLigne.size === 0) return;

    // 2) Emprise horizontale de chaque colonne, lue sur la 1re ligne principale.
    const premiere = rowEls[0];
    const cells = premiere?.querySelectorAll<HTMLTableCellElement>("td");
    if (!cells || cells.length === 0) return;

    // Bas de la fiche, dans le repère de `.ft-body-scroll` : la table n'y est
    // pas forcément à l'ordonnée 0 (bordure, marge éventuelle).
    const hauteurContenu = table.offsetTop + table.offsetHeight;
    const suivant: FtLabel[] = [];

    for (const { cle, td } of FT_LABEL_COLS) {
      const cell = cells[td];
      if (!cell) continue;
      const left = cell.offsetLeft;
      const width = cell.offsetWidth;

      const segs = scrollSegmentsRef.current[cle] ?? [];
      // Bornes : le haut du segment suivant EST le bas du segment courant. Aucun
      // trou, aucun recouvrement — donc jamais deux étiquettes au même endroit.
      const hauts: number[] = [];
      for (const s of segs) {
        const y = s.sousBarre
          ? centreParLigne.get(s.ligneDebut)
          : hautParLigne.get(s.ligneDebut);
        hauts.push(typeof y === "number" ? y : NaN);
      }
      for (let k = 0; k < segs.length; k++) {
        const haut = hauts[k];
        if (!Number.isFinite(haut)) continue;
        const valeur = segs[k].valeur;
        if (!valeur) continue;
        // Bas = premier haut suivant réellement mesurable (une ligne d'ouverture
        // peut manquer si le parcours est tronqué), sinon le bas de la fiche.
        let bas = hauteurContenu;
        for (let n = k + 1; n < hauts.length; n++) {
          if (Number.isFinite(hauts[n])) {
            bas = hauts[n];
            break;
          }
        }
        if (bas <= haut) continue;
        suivant.push({ col: cle, valeur, haut, bas, left, width });
      }
    }

    // 3) Plages orange des zones CSV (cf. `orangeRangesRef`).
    const oranges: Array<[number, number]> = [];
    for (const el of Array.from(
      table.querySelectorAll<HTMLElement>(
        ".ft-v-cell.ft-v-csv-full, .ft-v-cell.ft-v-csv-top, .ft-v-cell.ft-v-csv-bottom"
      )
    )) {
      const t = el.offsetTop;
      const h = el.offsetHeight;
      if (el.classList.contains("ft-v-csv-top")) oranges.push([t, t + h / 2]);
      else if (el.classList.contains("ft-v-csv-bottom"))
        oranges.push([t + h / 2, t + h]);
      else oranges.push([t, t + h]);
    }
    oranges.sort((a, b) => a[0] - b[0]);
    orangeRangesRef.current = oranges;

    // Emprise des colonnes Vmax (2e) et KM (3e) pour l'indicateur de position.
    // On passe par getBoundingClientRect et non par offsetLeft : `cells` a pour
    // offsetParent `.ft-body-scroll`, alors que l'indicateur est place dans le
    // conteneur defilant, qui est un AUTRE repere. La difference des rectangles
    // est juste quel que soit l'emboitement.
    const conteneur = scrollContainerRef.current;
    if (conteneur && cells[1] && cells[2]) {
      const base = conteneur.getBoundingClientRect().left;
      const rVmax = cells[1].getBoundingClientRect();
      const rKm = cells[2].getBoundingClientRect();
      const cols = {
        vmax: { left: Math.round(rVmax.left - base), width: Math.round(rVmax.width) },
        km: { left: Math.round(rKm.left - base), width: Math.round(rKm.width) },
      };
      setFtIndicCols((prev) =>
        JSON.stringify(prev) === JSON.stringify(cols) ? prev : cols
      );
    }

    setFtLabels((prev) =>
      JSON.stringify(prev) === JSON.stringify(suivant) ? prev : suivant
    );
    // La liste peut être identique alors que le contenu a bougé sous elle
    // (changement d'orange, retour au même scrollTop) : on force le calage.
    dernierCalageRef.current = -1;
    majEtiquettes(true);
  }, [majEtiquettes]);

  // Le calage suit le DOM : dès que la liste change, les nœuds sont neufs et
  // leur `top` vaut 0. `useLayoutEffect` les place AVANT la peinture, sinon on
  // voit toutes les étiquettes clignoter en haut de la fiche.
  React.useLayoutEffect(() => {
    labelNodesRef.current.length = ftLabels.length;
    majEtiquettes(true);
  }, [ftLabels, majEtiquettes]);

  /**
   * ⚠️ 14/08 (conservé) — Recalcul SANS évènement de défilement.
   *
   * Un observateur de redimensionnement plutôt qu'une liste d'évènements : la
   * mise à l'échelle, le pli/dépli du bloc info, la rotation de l'iPad et le
   * chargement d'un train changent tous la géométrie du tableau, mais aucun
   * n'émet de `scroll`. Les énumérer un par un revenait à en oublier un au
   * prochain ajout ; observer la taille les couvre tous, y compris ceux qui
   * n'existent pas encore.
   */
  const etiquettesObserverRef = React.useRef<ResizeObserver | null>(null);
  const observerLesEtiquettes = React.useCallback(
    (el: HTMLDivElement | null) => {
      etiquettesObserverRef.current?.disconnect();
      etiquettesObserverRef.current = null;
      if (!el || typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(() => {
        // Après le reflow, sinon on mesure la géométrie d'avant.
        requestAnimationFrame(() => recalculerEtiquettes());
      });
      ro.observe(el); // hauteur visible : pli/dépli, rotation
      const table = el.querySelector("table.ft-table");
      if (table) ro.observe(table); // hauteur du contenu : mise à l'échelle
      etiquettesObserverRef.current = ro;
    },
    [recalculerEtiquettes]
  );
  React.useEffect(() => () => etiquettesObserverRef.current?.disconnect(), []);


  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    scrollContainerRef.current = el;

    const scrollTop = el.scrollTop;

    // --- Gestion scroll manuel vs scroll automatique ---
    if (autoScrollEnabled) {
      if (isProgrammaticScrollRef.current) {
        // Scroll provoqué par notre code (auto-scroll) → on ne déclenche pas le mode manuel
        isProgrammaticScrollRef.current = false;
        // On met à jour la position "officielle" de l'auto-scroll
        lastAutoScrollTopRef.current = scrollTop;
      } else {
        // Scroll manuel utilisateur pendant que le mode horaire est actif
        isManualScrollRef.current = true;
        // Un retour en cours est interrompu : l'utilisateur reprend la main.
        if (ressortAnimRef.current !== null) {
          window.cancelAnimationFrame(ressortAnimRef.current);
          ressortAnimRef.current = null;
        }

        // On relance un timer de 5s à chaque nouveau mouvement manuel
        if (manualScrollTimeoutRef.current !== null) {
          window.clearTimeout(manualScrollTimeoutRef.current);
        }

        manualScrollTimeoutRef.current = window.setTimeout(() => {
          manualScrollTimeoutRef.current = null;

          // En stand-by, l'utilisateur choisit une ligne de référence : ne pas déclencher le ressort
          if (standbyLockedRowRef.current !== null) { isManualScrollRef.current = false; return; }

          const container = scrollContainerRef.current;
          if (!container) { isManualScrollRef.current = false; return; }
          if (!autoScrollEnabledRef.current) { isManualScrollRef.current = false; return; }

          const target = lastAutoScrollTopRef.current;
          if (target == null) { isManualScrollRef.current = false; return; }

          // 10/10 — RETOUR GLISSÉ au lieu du saut sec : animation rAF de RESSORT_DUREE_MS
          // (ease in-out). `isManualScrollRef` reste vrai pendant l'animation pour que le
          // tick ne se batte pas avec elle ; chaque écriture est marquée programmatique.
          const from = container.scrollTop;
          const t0 = performance.now();
          const step = (now: number) => {
            const k = Math.min(1, (now - t0) / RESSORT_DUREE_MS);
            const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
            isProgrammaticScrollRef.current = true;
            container.scrollTop = from + (target - from) * e;
            if (k < 1) {
              ressortAnimRef.current = window.requestAnimationFrame(step);
            } else {
              ressortAnimRef.current = null;
              isManualScrollRef.current = false;
            }
          };
          ressortAnimRef.current = window.requestAnimationFrame(step);
        }, 5000);
      }
    } else {
      // Mode horaire coupé → on désactive toute logique de retour auto
      isManualScrollRef.current = false;
      if (manualScrollTimeoutRef.current !== null) {
        window.clearTimeout(manualScrollTimeoutRef.current);
        manualScrollTimeoutRef.current = null;
      }
    }

    // Calage des étiquettes du scroll intelligent. La boucle rAF le fait déjà à
    // 60 fps ; cet appel-ci sert au défilement à l'arrêt (fiche consultée hors
    // parcours), quand la boucle tourne mais que rien ne la déclenche.
    majEtiquettes();
  };

  //
  // ===== 1. NUMÉRO DE TRAIN ET PORTION DE PARCOURS ===================
  //
  // trainNumber = numéro du train (sans les zéros initiaux), reçu via lim:train / lim:train-change
  // routeStart / routeEnd = gares extrémités du parcours réel (ex "Barcelona Sants" → "Can Tunis AV")
  //
  const [trainNumber, setTrainNumber] = useState<number | null>(null);

    // ===== FT VIEW MODE (alternance ES/FR, sans fusion) =====
  type FtViewMode = "AUTO" | "ES" | "FR";
  const [ftViewMode, setFtViewMode] = useState<FtViewMode>("AUTO");

  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent;
      const mode = ce?.detail?.mode;
      if (mode === "AUTO" || mode === "ES" || mode === "FR") {
        setFtViewMode(mode);
      }
    };
    window.addEventListener("ft:view-mode-change", handler as EventListener);
    return () => {
      window.removeEventListener("ft:view-mode-change", handler as EventListener);
    };
  }, []);

  // Liste blanche : seuls ces trains peuvent afficher FT France (à terme)
  const FT_FR_WHITELIST = useMemo(
    () => new Set<number>([9712, 9714, 9707, 9709, 9705, 9710]),
    []
  );

  // Pour cette étape : AUTO = ES par défaut (l’auto GPS viendra ensuite)
  const effectiveFtView: "ES" | "FR" = useMemo(() => {
    if (ftViewMode === "ES") return "ES";
    if (ftViewMode === "FR") {
      return trainNumber !== null && FT_FR_WHITELIST.has(trainNumber) ? "FR" : "ES";
    }
    // AUTO
    return "ES";
  }, [ftViewMode, trainNumber, FT_FR_WHITELIST]);


  const [routeStart, setRouteStart] = useState<string>("");

  const [routeEnd, setRouteEnd] = useState<string>("");

  // LTV reçues depuis le tableau LTV, utilisées uniquement pour afficher
  // des remarques orange dans la colonne Dependencia de la FT.
  const [ftLtvRows, setFtLtvRows] = useState<FtLtvRowForFtDisplay[]>([]);

  useEffect(() => {
    const onLtvParsed = (e: Event) => {
      const ce = e as CustomEvent<any>;
      const detail = ce?.detail ?? {};

      const incomingRows = Array.isArray(detail.rows)
        ? (detail.rows as FtLtvRowForFtDisplay[])
        : [];

      setFtLtvRows(incomingRows);

      console.log("[FT][LTV] ltv:parsed reçu", {
        mode: detail.mode ?? null,
        source: detail.source ?? null,
        rowsCount: incomingRows.length,
      });

      logTestEvent("ft:ltv:rows-received", {
        mode: detail.mode ?? null,
        source: detail.source ?? null,
        rowsCount: incomingRows.length,
      });
    };

    const clear = () => {
      setFtLtvRows([]);
    };

    window.addEventListener("ltv:parsed", onLtvParsed as EventListener);
    window.addEventListener("lim:clear-pdf", clear as EventListener);
    window.addEventListener("ft:clear-pdf", clear as EventListener);

    return () => {
      window.removeEventListener("ltv:parsed", onLtvParsed as EventListener);
      window.removeEventListener("lim:clear-pdf", clear as EventListener);
      window.removeEventListener("ft:clear-pdf", clear as EventListener);
    };
  }, []);

  // 🕐 Heures détectées (reçues via ft:heures)
  const [heuresDetectees, setHeuresDetectees] = useState<string[]>([]);

  // 🅲 Codes "Com" détectés (reçus via ft:codesC)
  const [codesCFlat, setCodesCFlat] = useState<string[]>([]);

  // 🅲 Codes "Com" résolus par heure (via ft:codesC:resolved)
  const [codesCParHeure, setCodesCParHeure] = useState<Record<string, string[]>>(
    {}
  );

  // 🔁 Valeurs CONC résolues par heure (via ft:conc:resolved)
  const [concParHeure, setConcParHeure] = useState<Record<string, string[]>>({});
  const rcPrintedSegmentsRef = React.useRef<Set<number>>(new Set());
  const vPrintedSegmentsRef = React.useRef<Set<number>>(new Set());
  const arrivalEventsRef = React.useRef<
    { arrivalMin: number; rowIndex: number }[]
  >([]);
  // 30/09 — lignes qui n'ont QU'une heure de depart (l'origine du train). Elles ne
  // sont pas dans `arrivalEvents` (pas d'arrivee), donc `findNearestCommercialStopRowIndex`
  // ne les voyait pas : au depart de Perpignan le 30/09, l'arret a ete classe
  // « pleine ligne » et le delta n'a jamais ete recale sur le depart reel.
  const departureOnlyRowsRef = React.useRef<{ rowIndex: number }[]>([]);

  // -- écoute du numéro de train
  useEffect(() => {
    function handleIncomingTrain(e: any, sourceName: string) {
      if (!e?.detail) return;
      const raw = e.detail.trainNumber;
      const n = typeof raw === "number" ? raw : parseInt(raw, 10);
      if (!isNaN(n)) {
        console.log("[FT] Reçu event " + sourceName + ", trainNumber=", n);
        setTrainNumber(n);
      } else {
        console.warn(
          "[FT] Event " + sourceName + " reçu mais trainNumber illisible:",
          e.detail
        );
      }
    }

    function handlerTrainChange(e: any) {
      handleIncomingTrain(e, "lim:train-change");
    }

    function handlerTrain(e: any) {
      handleIncomingTrain(e, "lim:train");
    }

    window.addEventListener(
      "lim:train-change",
      handlerTrainChange as EventListener
    );
    window.addEventListener("lim:train", handlerTrain as EventListener);

    return () => {
      window.removeEventListener(
        "lim:train-change",
        handlerTrainChange as EventListener
      );
      window.removeEventListener("lim:train", handlerTrain as EventListener);
    };
  }, []);

  // -- écoute des infos LIM complètes pour récupérer origenDestino (origine → destination)
  useEffect(() => {
    function handlerLimParsed(e: any) {
      const d = e?.detail || {};
      const odRaw = d.origenDestino ?? d.relation ?? "";
      if (typeof odRaw === "string" && odRaw.trim().length > 0) {
        // ex: "Barcelona Sants - Can Tunis AV"
        // ex: "Figueres-Vilafant - Limite ADIF - LFPSA"
        //
        // stratégie :
        // - split UNIQUEMENT sur les séparateurs avec espaces (" - " ou " – ")
        //   pour ne pas casser des noms comme "Figueres-Vilafant"
        // - origine = 1er segment
        // - destination = tout le reste re-joint avec " - "
        const parts = odRaw
          .split(/\s+[-–]\s+/)
          .map((s: string) => s.trim())
          .filter(Boolean);

        if (parts.length >= 2) {
          const start = parts[0];
          const end = parts.slice(1).join(" - ");
          console.log(
            "[FT] lim:parsed origenDestino=",
            odRaw,
            "=>",
            start,
            "→",
            end
          );
          setRouteStart(start);
          setRouteEnd(end);
        } else {
          console.warn("[FT] origenDestino non découpable:", odRaw);
        }
      }
    }

    window.addEventListener("lim:parsed", handlerLimParsed as EventListener);
    return () => {
      window.removeEventListener(
        "lim:parsed",
        handlerLimParsed as EventListener
      );
    };
  }, []);

  // -- écoute des heures détectées par ftParser (ft:heures)
  useEffect(() => {
    function handlerFtHeures(e: any) {
      const d = e?.detail || {};
      const byPage = Array.isArray(d.byPage) ? d.byPage : [];
      const heures: string[] = byPage.flatMap((p: any) =>
        Array.isArray(p?.heures) ? p.heures : []
      );

      setHeuresDetectees(heures);

      // Log simple pour validation (aucune modif du tableau à ce stade)
      console.log("[FT] Reçu ft:heures — total=", heures.length, heures);
    }

    window.addEventListener("ft:heures", handlerFtHeures as EventListener);
    return () => {
      window.removeEventListener("ft:heures", handlerFtHeures as EventListener);
    };
  }, []);

  // -- écoute des codes C (ft:codesC) — MAJ d'état + logs
  useEffect(() => {
    function handlerFtCodesC(e: any) {
      const detail = e?.detail ?? {};
      const flat: string[] = Array.isArray((detail as any).flat)
        ? (detail as any).flat
        : [];
      const byPage: any[] = Array.isArray((detail as any).byPage)
        ? (detail as any).byPage
        : [];

      // ➜ Met à jour l'état centralisé pour un usage futur (mapping, affichage)
      setCodesCFlat(flat);

      // Logs de contrôle (on garde un aperçu par page)
      const perPageCounts = byPage.map((p: any) => ({
        page: p?.page,
        count: Array.isArray(p?.values) ? p.values.length : 0,
        sample: Array.isArray(p?.values) ? p.values.slice(0, 6) : [],
      }));
      console.log("[FT] Reçu ft:codesC — total=", flat.length, {
        perPage: perPageCounts,
        flatSample: flat.slice(0, 20),
      });
    }

    window.addEventListener("ft:codesC", handlerFtCodesC as EventListener);
    return () => {
      window.removeEventListener("ft:codesC", handlerFtCodesC as EventListener);
    };
  }, []);

  // -- écoute des codes C résolus avec leur heure (ft:codesC:resolved)
  useEffect(() => {
    function handlerFtCodesCResolved(e: any) {
      const d = e?.detail ?? {};
      const items = Array.isArray(d.items) ? d.items : [];
      const map: Record<string, string[]> = {};

      for (const it of items) {
        const heure = (it.heure ?? "").trim();
        const com = (it.com ?? "").trim();
        if (!heure || !com) continue;
        if (!map[heure]) map[heure] = [];
        map[heure].push(com);
      }

      setCodesCParHeure(map);
      console.log("[FT] Reçu ft:codesC:resolved => codesCParHeure =", map);
    }

    window.addEventListener(
      "ft:codesC:resolved",
      handlerFtCodesCResolved as EventListener
    );
    return () => {
      window.removeEventListener(
        "ft:codesC:resolved",
        handlerFtCodesCResolved as EventListener
      );
    };
  }, []);

  // -- écoute des valeurs CONC résolues avec leur heure (ft:conc:resolved)
  useEffect(() => {
    function handlerFtConcResolved(e: any) {
      const d = e?.detail ?? {};
      const items = Array.isArray(d.items) ? d.items : [];
      const map: Record<string, string[]> = {};

      for (const it of items) {
        const heure = (it.heure ?? "").trim();
        const conc = (it.conc ?? "").trim();
        if (!heure || !conc) continue;
        if (!map[heure]) map[heure] = [];
        map[heure].push(conc);
      }

      setConcParHeure(map);
      console.log("[FT] Reçu ft:conc:resolved => concParHeure =", map);
    }

    window.addEventListener(
      "ft:conc:resolved",
      handlerFtConcResolved as EventListener
    );
    return () => {
      window.removeEventListener(
        "ft:conc:resolved",
        handlerFtConcResolved as EventListener
      );
    };
  }, []);

  // -- écoute du bouton play/pause (auto-scroll) venant du TitleBar
  const [autoScrollEnabled, setAutoScrollEnabled] = useState(false);
  const autoScrollEnabledRef = React.useRef(false);
  const referenceModeRef = React.useRef<ReferenceMode>("HORAIRE");

  // =========================
  // Direction attendue (source: TitleBar)
  // UP => PK croissants, DOWN => PK décroissants
  // =========================
  type ExpectedDir = "UP" | "DOWN";

  const expectedDirRef = React.useRef<ExpectedDir | null>(null);
  const expectedDirTrainRef = React.useRef<string | null>(null);
  const expectedDirSourceRef = React.useRef<string | null>(null);

  // stats cohérence GPS (fenêtre glissante)
  const dirLastPkRef = React.useRef<number | null>(null);
  const dirWindowRef = React.useRef<{ startTs: number; sample: number; mismatch: number }>({
    startTs: 0,
    sample: 0,
    mismatch: 0,
  });
  const dirLastMismatchEmitAtRef = React.useRef<number>(0);

  useEffect(() => {
    referenceModeRef.current = referenceMode;
  }, [referenceMode]);


  useEffect(() => {
    autoScrollEnabledRef.current = autoScrollEnabled;
  }, [autoScrollEnabled]);

  useEffect(() => {
    console.log("[FT][mode] referenceMode changé =>", referenceMode);

    window.dispatchEvent(
      new CustomEvent("lim:reference-mode", {
        detail: { mode: referenceMode },
      })
    );

if (referenceMode === "GPS" && standbyLockedRowRef.current === null) {
  inStandbyRef.current = false;
  window.dispatchEvent(
    new CustomEvent("lim:hourly-mode", {
      detail: { enabled: autoScrollEnabledRef.current, standby: false },
    })
  );

  logTestEvent("ft:standby:visual-clear", {
    reason: "reference_mode_gps",
    autoScrollEnabled: autoScrollEnabledRef.current,
  });
}
  }, [referenceMode]);

  // écoute du mode test (ON/OFF)
  useEffect(() => {
    function handleTestMode(e: any) {
      const enabled = !!e?.detail?.enabled;
      setTestModeEnabled(enabled);
    }

    window.addEventListener("lim:test-mode", handleTestMode as EventListener);
    return () => {
      window.removeEventListener("lim:test-mode", handleTestMode as EventListener);
    };
  }, []);

  // écoute du sens attendu (venant de TitleBar)
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<any>;
      const d = ce?.detail ?? {};
      const dir = d?.expectedDir as string | undefined;

      if (dir !== "UP" && dir !== "DOWN") return;

      expectedDirRef.current = dir;
      expectedDirTrainRef.current = typeof d?.train === "string" ? d.train : null;
      expectedDirSourceRef.current = typeof d?.source === "string" ? d.source : null;

      // reset stats (on repart propre à chaque changement de sens)
      dirLastPkRef.current = null;
      dirWindowRef.current = { startTs: 0, sample: 0, mismatch: 0 };
      dirLastMismatchEmitAtRef.current = 0;

      logTestEvent("direction:expected:set", {
        expectedDir: dir,
        train: expectedDirTrainRef.current,
        source: expectedDirSourceRef.current,
      });
    };

    window.addEventListener("lim:expected-direction", handler as EventListener);
    window.addEventListener("ft:expected-direction", handler as EventListener);
    return () => {
      window.removeEventListener("lim:expected-direction", handler as EventListener);
      window.removeEventListener("ft:expected-direction", handler as EventListener);
    };
  }, []);


  const autoScrollBaseRef =
    React.useRef<{
      realMinInt: number       // minutes entières — pour updateFromClock (ligne active)
      realMinFloat: number     // minutes + secondes — pour interpolation continue (barre rouge)
      firstHoraMin: number
      fixedDelay: number       // minutes (arrondi, pour l'affichage actuel)
      deltaSec: number         // secondes (signé, exact au moment du Play)
    } | null>(null);

  const lastDeltaRecalageRef = React.useRef<{
    rowIndex: number;
    source: "MANUAL" | "GPS";
    ts: number;
  } | null>(null);

  // Ligne cible pour un recalage manuel (mode Standby)
  const recalibrateFromRowRef = React.useRef<number | null>(null);
  // ✅ Verrou dédié : ligne qui a réellement déclenché l'entrée en standby
  const standbyLockedRowRef = React.useRef<number | null>(null);
  // 23/10 — copie « vivante » de rawEntries pour les handlers enregistrés une seule fois
  // (closure figée au 1er rendu). Alimentée à chaque rendu, juste avant handleBodyClick.
  const rawEntriesRef = React.useRef<any[]>([]);

  /**
   * STAND-BY : la position verticale est-elle gelée ?
   *
   * ⚠️ 21/08 — POURQUOI CE DRAPEAU EXISTE. Pendant un stand-by, la fiche
   * CONTINUAIT DE DÉFILER lentement, comme si de rien n'était (constaté en ligne
   * le 20/08 sur le 9715, en affichage vertical, mode horaire). Le stand-by avait
   * pourtant bien lieu, et le recalage à la sortie fonctionnait : seule la
   * position n'était pas gelée.
   *   C'est le MÊME défaut que celui corrigé le 27/07 dans `useTrainDist.ts`
   *   (`inStandbyRef`, moteur HORIZONTAL). Le moteur VERTICAL n'avait jamais reçu
   *   l'équivalent : son tick ne contenait aucune mention de stand-by.
   *
   * INVARIANT : ce drapeau vaut exactement ce qu'affiche le 🕑 de la barre de
   * titre, parce qu'il est posé et levé aux mêmes endroits que l'événement
   * `lim:hourly-mode` qui pilote cet indicateur — 4 entrées, 4 sorties, dont 6
   * passent par `handlerAutoScroll`. 🕑 orange = position gelée. C'est vérifiable
   * à l'œil, et c'est ce qui garantit qu'on ne peut pas rester gelé sans le voir.
   */
  const inStandbyRef = React.useRef(false);

  /**
   * FILET du stand-by initial sous GPS (21/08).
   *
   * La règle métier veut qu'on n'entre PAS en stand-by quand le GPS est bon : la
   * détection d'arrêt doit prendre le relais, et le départ réel la lever. Mais
   * cet armement d'arrêt n'a pas pu être prouvé à Perpignan, même en rejouant la
   * session réelle du 20/08. Retirer le stand-by sans preuve, c'est risquer de
   * n'avoir NI stand-by NI arrêt : plus aucune base de delta au départ réel.
   * D'où ce filet : si personne n'a pris le relais au bout du délai, on repose
   * le stand-by. Les deux issues sont donc sûres, et le journal dit laquelle
   * s'est produite (`ui:standby:filet-declenche` / `filet-inutile`).
   */
  const filetStandbyTimerRef = React.useRef<number | null>(null);
  const FILET_STANDBY_MS = 20000;
  // GPS ARRÊT mode : données de l'arrêt en cours (null = pas en mode ARRÊT)
  const stationArretRef = React.useRef<StationArretState | null>(null);
  // "Prochain arrêt" : row de la dernière gare commerciale dont on est PARTI.
  // Le bloc next-stop ne cherche qu'APRÈS ce row (pas après activeRowIndex).
  const nextStopAnchorRowRef = React.useRef<number>(-1);
  // Timestamp de départ réel pour le recalage (consommé une seule fois)
  const recalibrateAtTimeRef = React.useRef<Date | null>(null);
  // Bug 1 fix : blocage du recalcul delta au premier Play (stand-by initial)
  const skipInitialStandbyRecalibrationRef = React.useRef(false);
  // Bug 2 fix : compteur pour forcer le re-déclenchement du useEffect de recalibration
  // (utile quand autoScrollEnabled reste true pendant la sortie de stand-by)
  const [recalibrateTrigger, setRecalibrateTrigger] = React.useState(0);
  const [forceRealignTrigger, setForceRealignTrigger] = React.useState(0);
  // Dernière ligne FT utilisée comme “point d’ancrage” GPS
  const lastAnchoredRowRef = React.useRef<number | null>(null);
  // 20/11 — dernière ligne dont l'écart « précision trop mauvaise » a été journalisé (anti-spam,
  // la ligne restant candidate au recalage sur les positions suivantes).
  const lastPoorAccuracySkipRowRef = React.useRef<number | null>(null);
  // 10/10 — redémarrage à chaud : le delta d'avant est conservé, le premier ancrage GPS ne
  // doit pas le recalculer sur une ligne déjà franchie (+4 pendant 90 s le 10/10, 9705).
  const keepDeltaAfterResetRef = React.useRef<boolean>(false);
  // 10/10 — dernière position donnée par la COURBE (vertical), pour la continuité du repli.
  const lastEmpiricalVertRef = React.useRef<{ anchorPk: number; pk: number; minFloat: number } | null>(null);
  // Premier démarrage déjà “consommé” ?
  const initialStandbyDoneRef = React.useRef(false);
  // Index de la première ligne principale non-noteOnly (tenu à jour plus bas)
  const firstNonNoteIndexRef = React.useRef<number | null>(null);

  // Lorsque le mode de référence repasse en GPS, on nettoie toute sélection Standby / recalage manuel
  useEffect(() => {
    if (referenceMode !== "GPS") return;

    if (selectedRowIndex !== null) {
      setSelectedRowIndex(null);
    }
    // Ne pas effacer si un recalage de départ ARRET GPS est en attente :
    // le useEffect [recalibrateTrigger] doit lire recalibrateFromRowRef avant de le vider.
    if (recalibrateAtTimeRef.current === null) {
      recalibrateFromRowRef.current = null;
    }
  }, [referenceMode, selectedRowIndex]);

  // Référence vers le conteneur scrollable de FTScrolling
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null);

  // Position verticale "continue" du train (px dans le viewport scrollable)
  const [trainPosYpx, setTrainPosYpx] = useState<number | null>(null);

  /**
   * Bandes de surlignage géographique des notes (rectangles en px, dans le
   * repère de `.ft-body-scroll`). Calculées par l'effet de mesure #25, qui est
   * le seul endroit où la conversion PK → pixel est fiable.
   */
  type NoteBand = { top: number; height: number; left: number; width: number };
  const [noteBands, setNoteBands] = useState<NoteBand[]>([]);

  /**
   * Textes de notes positionnés en HAUT de leur zone kilométrique (décision
   * 12/08). Ils sortent du flux du tableau : une zone commence à un PK
   * quelconque, donc « en haut de la zone » n'est pas une position de ligne.
   * `entryIndex` pointe la note dans `rawEntries` (le texte est rendu au render).
   */
  type NoteOverlay = { top: number; left: number; width: number; entryIndex: number };
  const [noteOverlays, setNoteOverlays] = useState<NoteOverlay[]>([]);

  /**
   * Bandes LTV (orange très pâle), même mécanique que les bandes de notes.
   * ⚠️ Les zones LTV se RECOUVRENT beaucoup (10 LTV → 12 paires en recouvrement
   * sur le 9705, en deux grappes). Peintes telles quelles en `multiply`, les
   * superpositions donneraient un orange d'autant plus foncé qu'il y a de LTV,
   * soit une échelle de gravité involontaire. Elles sont donc FUSIONNÉES avant
   * peinture → teinte uniforme (décision 12/08).
   */
  const [ltvBands, setLtvBands] = useState<NoteBand[]>([]);
  // Colonne LTV (prototype 26/10) : inscriptions « vitesse voie » et séparateurs.
  const [ltvLabels, setLtvLabels] = useState<Array<{ top: number; left: number; text: string; color: number }>>([]);
  const [ltvSep, setLtvSep] = useState<{ left: number; mid: number; height: number } | null>(null);
  const [ltvEdges, setLtvEdges] = useState<Array<{ top: number; left: number; width: number; color: number }>>([]);

  /**
   * Bandes de TUNNEL (gris clair) dans la seule colonne KM — 26/10, demande
   * utilisateur, équivalent vertical des bandes de la vue horizontale. Mêmes
   * bornes exactes (`TUNNEL_ZONES_PKINTERNAL`, sans la marge GPS de 150 m).
   * UNIQUEMENT en mise à l'échelle : hors échelle l'espacement des lignes ne
   * traduit aucune distance et la bande deviendrait illisible (choix utilisateur).
   */
  const [tunnelBands, setTunnelBands] = useState<NoteBand[]>([]);


  /**
   * Graduations kilométriques de la colonne KM (mode mise à l'échelle seulement).
   * Positionnées sur `pk_internal`, PK CONTINU sur toute la ligne : les PK
   * affichés, eux, changent de repère selon le réseau (RFN, LFP, ADIF) et
   * repartent à zéro, ce qui rendrait la graduation incohérente aux transitions.
   */
  // `tunnel` : graduation tombant dans un tunnel → dessinée en blanc sur le gris.
  const [kmTicks, setKmTicks] = useState<Array<{ top: number; left: number; width: number; tunnel: boolean }>>([]);

  // --- Continuité ORANGE -> RED (ancrage visuel) + anti-retour arrière en RED ---
  const lastTrainPosYpxRef = React.useRef<number | null>(null);
  const prevGpsStateUiRef = React.useRef<GpsStateUi>("RED");

  // Variante de courbe empirique : composition (US/UM) + nombre de moteurs
  // isolés, tous deux saisis dans le bloc info. Tant qu'une seule courbe est
  // mesurée, la sélection retombe dessus — déposer une variante suffira.
  const curveVariantRef = React.useRef<{ composition: string | null; moteursIsoles: number }>({
    composition: null,
    moteursIsoles: 0,
  });

  React.useEffect(() => {
    const onComposition = (e: Event) => {
      const d = (e as CustomEvent).detail;
      const v = d?.displayedComposition ?? d?.normalizedComposition ?? null;
      curveVariantRef.current.composition = typeof v === "string" ? v : null;
    };
    const onMoteurs = (e: Event) => {
      const n = (e as CustomEvent).detail?.moteursIsoles;
      if (typeof n === "number" && Number.isFinite(n)) {
        curveVariantRef.current.moteursIsoles = n;
      }
    };
    window.addEventListener("lim:displayed-composition-change", onComposition as EventListener);
    window.addEventListener("lim:moteurs-isoles-change", onMoteurs as EventListener);
    return () => {
      window.removeEventListener("lim:displayed-composition-change", onComposition as EventListener);
      window.removeEventListener("lim:moteurs-isoles-change", onMoteurs as EventListener);
    };
  }, []);
  // Réseau (ADIF/LFP/RFN) déduit de s_km dans le handler gps:position, diffusé au bloc
  // info (catégorie) au changement seulement. Pas de s_km valide (tunnel/GPS perdu) →
  // pas d'émission = catégorie gelée sur la dernière valeur, réévaluée au retour du GPS.
  const lastEmittedNetworkRef = React.useRef<"ADIF" | "LFP" | "RFN" | null>(null);

  // Courbe empirique : ancre STABLE {pk, heure}. Posée à la reprise (départ/gare), re-synchronisée
  // sur les bons fix GPS (≤ seuil), jamais re-posée sur un clignotement/fix douteux. La courbe se
  // rejoue en temps absolu cohérent à partir de cette ancre.
  const empiricalAnchorVertRef = React.useRef<{ pk: number; minFloat: number } | null>(null);
  // Vrai après une reprise à l'ORIGINE du parcours (Barcelone) : autorise le repli "ancre = origine"
  // dans le bloc position. Ailleurs (gare en cours), c'est le GPS qui (ré)ancre.
  const empiricalResumeAtOriginRef = React.useRef<boolean>(false);
  // 01/10 — vitesse GPS récente (km/h, fixes ≤ 50 m, fenêtre ≥ 8 s) pour l'estime à vitesse
  // constante en tunnel (repli avant l'horaire théorique).
  const lastGpsSpeedKmhRef = React.useRef<number | null>(null);
  const lastSpeedFixRef = React.useRef<{ t: number; s: number } | null>(null);
  // 10/10 — vue courante (ES/FR) en ref, pour l'affichage du delta depuis le handler GPS.
  const effectiveFtViewRef = React.useRef<"ES" | "FR">("ES");
  const lastEmpVertLogAtRef = React.useRef<number>(0);

  // Pendant RED : on applique un offset à l'horaire pour partir exactement du Y courant
  // Mode de reference precedent : sert a ancrer la position a l'ENTREE en mode horaire.
  const prevRefModeForAnchorRef = React.useRef<string | null>(null);
  const redHoraireAnchorRef = React.useRef<{
    anchorY: number;        // Y affiché au moment de l'entrée en RED
    baseHoraireY: number;   // Y horaire calculé au même instant
    offsetY: number;        // anchorY - baseHoraireY
  } | null>(null);


  useEffect(() => {
    const TICK_MS = 250;

    const parsePkFromRow = (tr: HTMLTableRowElement): number | null => {
      // Sit Km = 3e colonne
      const td = tr.querySelector<HTMLTableCellElement>("td:nth-child(3)");
      const txt = td?.textContent?.trim() ?? "";
      const n = Number(txt.replace(",", "."));
      return Number.isFinite(n) ? n : null;
    };

    const rowCenterY = (container: HTMLDivElement, tr: HTMLTableRowElement): number => {
      const VISUAL_OFFSET_PX = -2;
      return tr.offsetTop + tr.offsetHeight / 2 - container.scrollTop + VISUAL_OFFSET_PX;
    };

    const clampInViewportOrKeep = (y: number, h: number): number | null => {
      // Si hors viewport, on ne force pas à 0 (on garde la dernière valeur)
      if (y < 0 || y > h) return null;
      return y;
    };

    const commitTrainPos = (yCandidate: number | null) => {
      if (yCandidate == null) return;

      const yRounded = Math.round(yCandidate);
      const gpsStateNow = gpsStateUi;

      // #26 : position CONTENU = position viewport de la flèche + scrollTop courant
      // (les deux mesurés dans le même tick → cohérent). Pilote le scroll épinglé.
      const cPin = scrollContainerRef.current;
      if (cPin) trainContentYRef.current = yRounded + cPin.scrollTop;

      setTrainPosYpx((prev) => {
        let next = yRounded;

        // ✅ En RED : jamais de retour arrière (monotone)
        if (gpsStateNow === "RED" && prev != null) {
          next = Math.max(prev, next);
        }

        lastTrainPosYpxRef.current = next;
        return next;
      });
    };

    const tick = () => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const h = container.clientHeight;

      // -------------------------
      // Détection entrée/sortie RED (ancrage)
      // -------------------------
      const gpsStateNow = gpsStateUi;
      if (prevGpsStateUiRef.current !== gpsStateNow) prevGpsStateUiRef.current = gpsStateNow;

      // ⚓ ANCRAGE DE LA POSITION HORAIRE (correctif du "saut" a la bascule).
      // AVANT : l'ancrage etait declenche par la couleur GPS (RED uniquement). Or l'app passe en
      // mode horaire des l'etat ORANGE : a cet instant l'ancre etait EFFACEE et la position
      // recalculee en ABSOLU depuis l'horaire -> le train se teleportait la ou l'horaire le
      // croyait. On ancre desormais sur le MODE DE REFERENCE : a l'entree en HORAIRE on memorise
      // la DERNIERE POSITION CONNUE, et l'horaire ne sert plus qu'a faire PROGRESSER le train
      // depuis ce point. Au retour du GPS, l'ancre est levee (la position redevient absolue).
      const refModeNow = referenceModeRef.current;
      if (prevRefModeForAnchorRef.current !== refModeNow) {
        if (refModeNow === "HORAIRE") {
          const anchorY = lastTrainPosYpxRef.current;
          redHoraireAnchorRef.current =
            anchorY != null ? { anchorY, baseHoraireY: anchorY, offsetY: 0 } : null;
        } else {
          redHoraireAnchorRef.current = null;
        }
        prevRefModeForAnchorRef.current = refModeNow;
      }

      // =========================
// ⚠️ 21/08 — GEL DE LA POSITION EN STAND-BY.
      // Placé ICI et pas en tête de tick : tout ce qui précède doit continuer de
      // tourner — suivi de l'état GPS, et surtout ANCRAGE à la bascule de mode.
      // Sortir plus haut ferait perdre l'ancre, donc rejouerait la téléportation
      // de position corrigée le 21/07. Sortir ici n'arrête que ce qui committe
      // une nouvelle position : les deux branches ci-dessous.
      // La reprise n'est PAS concernée — elle se joue dans `handlerAutoScroll`,
      // qui repositionne sur la ligne verrouillée. Le recalage de sortie, qui
      // fonctionnait déjà, continue donc, avec moins de chemin à rattraper
      // puisque la position n'aura plus dérivé pendant le stand-by.
      if (inStandbyRef.current) return;

      // =========================
      // 1) GPS : interpolation PK (DOM) — basé sur un PK fictif continu (ADIF→LFP→RFN)
      // =========================
      if (referenceModeRef.current === "GPS") {
        const pkRaw = lastGpsPositionRef.current?.pk;
        const pkTrain =
          typeof pkRaw === "number" && Number.isFinite(pkRaw) ? pkRaw : null;

        if (pkTrain != null) {
          // PK -> U : voir les fonctions de module en tête de fichier (21/08).
          // GPS -> U
          const netGps = guessNetFromPk(pkTrain);
          const targetU = pkToU(pkTrain, netGps);

          // Re-synchronisation de l'ancre empirique sur une position GPS FIABLE (acc ≤ seuil),
          // en coordonnée U (= pkInternal, cohérent avec les segments, valable aussi en LFP/Perthus).
          // ON STOCKE pk ET heure DU MÊME FIX → la courbe rejoue ensuite en temps absolu cohérent.
          // On exige une vraie bonne précision (PAS de chemin "accuracy absente" : le relais souterrain
          // de La Sagrera donne des fix 64-335 m / PK faux qu'il ne faut SURTOUT pas adopter). L'ancre
          // n'est jamais remise à null ici : sur un fix douteux ou un clignotement, elle reste stable.
          {
            const accLatch = (lastGpsPositionRef.current as any)?.accuracy;
            if (typeof accLatch === "number" && accLatch <= GPS_RECALAGE_MAX_ACCURACY_M) {
              const riGps = (() => { try { return (window as any).__limgptDemo?.nowIso?.() ?? (window as any).__limgptReplay?.nowIso?.() ?? null; } catch { return null; } })();
              const ndGps = riGps ? new Date(riGps) : new Date();
              const nmfGps = ndGps.getHours() * 60 + ndGps.getMinutes() + ndGps.getSeconds() / 60;
              empiricalAnchorVertRef.current = { pk: targetU, minFloat: nmfGps };
            }
          }

          const rows = Array.from(
            container.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main")
          );

          const pts: { u: number; y: number }[] = [];

          for (const tr of rows) {
            // On prend le rowIndex réel (lié à rawEntries) au lieu du texte PK du DOM
            const idxStr = tr.getAttribute("data-ft-row");
            const idx = idxStr != null ? Number(idxStr) : NaN;
            if (!Number.isFinite(idx)) continue;

            const u = getRowU(rawEntries[idx] as any);
            if (u == null) continue;

            const VISUAL_OFFSET_PX = -2;
            const y =
              tr.offsetTop + tr.offsetHeight / 2 - container.scrollTop + VISUAL_OFFSET_PX;
            // ⚠️ CORRECTIF #26 : on garde TOUTES les lignes DOM, même hors viewport
            // (comme la branche horaire). Avant, le filtre `if (y<0||y>h) continue`
            // limitait l'interpolation aux lignes VISIBLES → quand le PK suivant était
            // hors écran (grand espacement, ex. 723.7 → FGV à 26 km), la position se
            // figeait sur la dernière ligne visible → le scroll épinglé s'arrêtait.

            pts.push({ u, y });
          }

          if (pts.length >= 2) {
            pts.sort((a, b) => a.u - b.u);

            // Clamp aux extrémités du parcours (toutes lignes confondues)
            if (targetU <= pts[0].u) {
              commitTrainPos(pts[0].y);
              return;
            }
            if (targetU >= pts[pts.length - 1].u) {
              commitTrainPos(pts[pts.length - 1].y);
              return;
            }

            let a = pts[0];
            let b = pts[pts.length - 1];

            for (let i = 0; i < pts.length - 1; i++) {
              const p0 = pts[i];
              const p1 = pts[i + 1];
              if (targetU >= p0.u && targetU <= p1.u) {
                a = p0;
                b = p1;
                break;
              }
            }

            if (b.u !== a.u) {
              let t = (targetU - a.u) / (b.u - a.u);
              if (t < 0) t = 0;
              if (t > 1) t = 1;

              const y = a.y + t * (b.y - a.y);
              commitTrainPos(y);
              return;
            } else {
              commitTrainPos(a.y);
              return;
            }
          }
        }
      }

      // =========================================
      // 2) HORAIRE : interpolation temps (DOM)
     // =========================================
      if (referenceModeRef.current === "HORAIRE" && autoScrollEnabledRef.current) {
        const base = autoScrollBaseRef.current;
        if (base) {
          // heure "effective" à la seconde (minutes float) — heure replay si disponible
          const replayIsoTick = (() => { try { return (window as any).__limgptDemo?.nowIso?.() ?? (window as any).__limgptReplay?.nowIso?.() ?? null; } catch { return null; } })();
          const now = replayIsoTick ? new Date(replayIsoTick) : new Date();
          const nowMinFloat =
            now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;

          const effectiveMinFloat =
            base.firstHoraMin + (nowMinFloat - (base.realMinFloat ?? base.realMinInt));

          const rows = Array.from(
            container.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main")
          );

          // Applique l'ancrage : l'horaire ne fournit plus une position ABSOLUE mais une
          // PROGRESSION a partir de la derniere position connue (cf. commentaire plus haut).
          const applyHoraireAnchor = (yHoraireRaw: number): number => {
            const lastY = lastTrainPosYpxRef.current;
            if (redHoraireAnchorRef.current == null && lastY != null) {
              redHoraireAnchorRef.current = {
                anchorY: lastY,
                baseHoraireY: yHoraireRaw,
                offsetY: lastY - yHoraireRaw,
              };
            }
            const anc = redHoraireAnchorRef.current;
            if (anc == null) return yHoraireRaw;
            if (anc.offsetY === 0 && lastY != null) {
              anc.baseHoraireY = yHoraireRaw;
              anc.offsetY = anc.anchorY - yHoraireRaw;
            }
            return yHoraireRaw + anc.offsetY;
          };

          // ─── Courbe empirique : profil de vitesse RÉEL au lieu de la VL théorique, à CHAQUE
          // tunnel. L'ancre {pk, heure} est posée à la REPRISE (départ/gare) et re-synchronisée
          // sur les bons fix GPS (≤ seuil) ; elle reste STABLE sur les clignotements/fix douteux.
          // On rejoue ici le temps écoulé sur la forme de la courbe en temps absolu cohérent.
          // Hors segment → empPk null → repli théorique. ───
          // Repli "origine" : juste après une reprise à l'origine (Barcelone), pose l'ancre sur le
          // 1er PK du parcours + l'heure courante (= instant réel de départ). Ne joue qu'au tout
          // début ; ensuite l'ancre est posée/mise à jour par le GPS et n'est plus null.
          if (empiricalAnchorVertRef.current == null && empiricalResumeAtOriginRef.current) {
            let originPk: number | null = null;
            for (let i = 0; i < rawEntries.length; i++) {
              const p = ftEntryPkNum(rawEntries[i]);
              if (p != null) { originPk = p; break; }
            }
            if (originPk != null && isInEmpiricalZone(originPk, { ...curveVariantRef.current, direction: routeDirection(rawEntries) })) {
              empiricalAnchorVertRef.current = { pk: originPk, minFloat: nowMinFloat };
              empiricalResumeAtOriginRef.current = false;
            }
          }
          {
            const ea = empiricalAnchorVertRef.current;
            const dirRoute = routeDirection(rawEntries);
            const variantDir = { ...curveVariantRef.current, direction: dirRoute };
            let empPk: number | null =
              ea != null
                ? empiricalPkAtElapsed(ea.pk, (nowMinFloat - ea.minFloat) * 60, variantDir)
                : null;
            let estimeSource: "empirique" | "vitesse-constante" = "empirique";
            if (ea != null && empPk != null) {
              lastEmpiricalVertRef.current = { anchorPk: ea.pk, pk: empPk, minFloat: nowMinFloat };
            }
            // 01/10 — ESTIME À VITESSE CONSTANTE en repli de la courbe (hors segment ou au-delà),
            // AVANT l'horaire théorique : dans le Perthus le 01/10, l'horaire supposait 146 km/h
            // pour un train à 288 — 4,9 km de retard à la sortie. Vitesse constante : 260 m.
            if (ea != null && empPk == null && dirRoute != null) {
              const v = lastGpsSpeedKmhRef.current;
              if (v != null && v >= 5) {
                const uDir = dirRoute === "SN" ? 1 : -1;
                // 10/10 — continuité : on repart de la DERNIÈRE position empirique de cette ancre
                // (et de son instant), pas de l'ancre : saut de 650 m sinon (Perthus, 9705).
                const le = lastEmpiricalVertRef.current;
                const from = le && le.anchorPk === ea.pk ? le : { pk: ea.pk, minFloat: ea.minFloat };
                let drU = from.pk + uDir * (v / 3600) * ((nowMinFloat - from.minFloat) * 60);
                // Jamais au-delà du prochain arrêt commercial : le train s'y arrêtera.
                const stopsU = (arrivalEventsRef.current || [])
                  .map((s) => getRowU(rawEntries[s.rowIndex]))
                  .filter((u): u is number => u != null && (u - ea.pk) * uDir > 0.05);
                if (stopsU.length) {
                  const next = uDir > 0 ? Math.min(...stopsU) : Math.max(...stopsU);
                  if ((drU - next) * uDir > 0) drU = next;
                }
                empPk = drU;
                estimeSource = "vitesse-constante";
              }
            }
            if (ea != null && empPk != null) {
              const ptsPk: { pk: number; y: number }[] = [];
              for (const tr of rows) {
                const di = Number(tr.getAttribute("data-ft-row"));
                const rpk = ftEntryPkNum(rawEntries[di]);
                if (rpk == null) continue;
                ptsPk.push({ pk: rpk, y: tr.offsetTop + tr.offsetHeight / 2 - container.scrollTop - 2 });
              }
              if (ptsPk.length >= 2) {
                ptsPk.sort((a, b) => a.pk - b.pk);
                let yEmp: number | null = null;
                if (empPk <= ptsPk[0].pk) yEmp = ptsPk[0].y;
                else if (empPk >= ptsPk[ptsPk.length - 1].pk) yEmp = ptsPk[ptsPk.length - 1].y;
                else {
                  for (let i = 0; i < ptsPk.length - 1; i++) {
                    const p0 = ptsPk[i], p1 = ptsPk[i + 1];
                    if (empPk >= p0.pk && empPk <= p1.pk) {
                      const tt = p1.pk === p0.pk ? 0 : (empPk - p0.pk) / (p1.pk - p0.pk);
                      yEmp = p0.y + tt * (p1.y - p0.y);
                      break;
                    }
                  }
                }
                if (yEmp != null) {
                  const nowT = Date.now();
                  if (nowT - lastEmpVertLogAtRef.current >= 5000) {
                    lastEmpVertLogAtRef.current = nowT;
                    logTestEvent("ft:tick-empirique", {
                      source: estimeSource,
                      direction: dirRoute,
                      anchorPk: Math.round(ea.pk * 1000) / 1000,
                      elapsedSec: Math.round((nowMinFloat - ea.minFloat) * 60),
                      empPk: Math.round(empPk * 1000) / 1000,
                      vKmh: lastGpsSpeedKmhRef.current != null ? Math.round(lastGpsSpeedKmhRef.current) : null,
                    });
                  }
                  commitTrainPos(Math.max(0, Math.min(yEmp, h)));
                  return;
                }
              }
            }
          }

          const parseMinutesFromRow = (tr: HTMLTableRowElement): number | null => {
            // ✅ Source de vérité principale : horaire théorique interne du moteur
            const dataIndexAttr = tr.getAttribute("data-ft-row");
            const dataIndex = dataIndexAttr ? parseInt(dataIndexAttr, 10) : NaN;

            if (Number.isFinite(dataIndex)) {
              const theoMin = horaTheoMinFloatByIndex[dataIndex];
              if (typeof theoMin === "number" && Number.isFinite(theoMin)) {
                return theoMin;
              }
            }

            // ✅ Fallback DOM (au cas où une ligne n'aurait pas d'heure théorique exploitable)
            const tdHora = tr.querySelector<HTMLTableCellElement>("td:nth-child(6)");

            const dep = tr.querySelector<HTMLSpanElement>(
              "td:nth-child(6) .ft-hora-depart"
            );
            const theo = tr.querySelector<HTMLSpanElement>(
              "td:nth-child(6) .ft-hora-theo"
            );

            let txt = ((dep?.textContent ?? theo?.textContent) ?? "").trim();

            if (!txt) {
              const raw = (tdHora?.textContent ?? "").trim();
              const mAny = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(raw);
              if (mAny) txt = mAny[0];
            }

            const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(txt);
            if (!m) return null;

            const hh = Number(m[1]);
            const mm = Number(m[2]);
            const ss = m[3] != null ? Number(m[3]) : 0;

            if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(ss)) {
              return null;
            }

            return hh * 60 + mm + ss / 60;
          };

          const pts: { m: number; y: number }[] = [];
          for (const tr of rows) {
            const m = parseMinutesFromRow(tr);
            if (m == null) continue;

            const VISUAL_OFFSET_PX = -2;
            const y =
              tr.offsetTop + tr.offsetHeight / 2 - container.scrollTop + VISUAL_OFFSET_PX;

            // ✅ On garde toutes les lignes DOM, même hors viewport.
            // On bornera seulement le Y final au moment du commit.
            pts.push({ m, y });
          }

          if (pts.length >= 2) {
            pts.sort((a, b) => a.m - b.m);

            // Clamp temporel sur les bornes connues
            if (effectiveMinFloat <= pts[0].m) {
              const yHoraireRaw = Math.max(0, Math.min(pts[0].y, h));

              const yFinal = applyHoraireAnchor(yHoraireRaw);

              commitTrainPos(Math.max(0, Math.min(yFinal, h)));
              return;
            }

            if (effectiveMinFloat >= pts[pts.length - 1].m) {
              const yHoraireRaw = Math.max(0, Math.min(pts[pts.length - 1].y, h));

              const yFinal = applyHoraireAnchor(yHoraireRaw);

              commitTrainPos(Math.max(0, Math.min(yFinal, h)));
              return;
            }

            let a = pts[0];
            let b = pts[pts.length - 1];

            for (let i = 0; i < pts.length - 1; i++) {
              const p0 = pts[i];
              const p1 = pts[i + 1];
              if (effectiveMinFloat >= p0.m && effectiveMinFloat <= p1.m) {
                a = p0;
                b = p1;
                break;
              }
            }

            if (b.m !== a.m) {
              let t = (effectiveMinFloat - a.m) / (b.m - a.m);
              if (t < 0) t = 0;
              if (t > 1) t = 1;

              const yHoraireRaw = a.y + t * (b.y - a.y);

              const yFinal = applyHoraireAnchor(yHoraireRaw);

              commitTrainPos(Math.max(0, Math.min(yFinal, h)));
              return;
            } else {
              const yHoraireRaw = a.y;

              const yFinal = applyHoraireAnchor(yHoraireRaw);

              commitTrainPos(Math.max(0, Math.min(yFinal, h)));
              return;
            }
          }
        }
      }

      // =========================
      // 3) fallback : ligne active
      // =========================
      const tr = container.querySelector<HTMLTableRowElement>(
        `tr.ft-row-main[data-ft-row="${activeRowIndex}"]`
      );
      if (!tr) return;

      const VISUAL_OFFSET_PX = -2;
      const y = tr.offsetTop + tr.offsetHeight / 2 - container.scrollTop + VISUAL_OFFSET_PX;

      // ✅ Au lieu de geler : on borne dans le viewport
      const clamped = Math.max(0, Math.min(y, h));
      commitTrainPos(clamped);
    };

    tick();

    const id = window.setInterval(tick, TICK_MS);
    return () => window.clearInterval(id);
  }, [activeRowIndex, gpsStateUi]);

  // #26 — SCROLL ÉPINGLÉ : une boucle rAF maintient la flèche (position continue
  // du train, `trainContentYRef`) à FT_PIN_FRACTION du haut du viewport, en
  // faisant glisser scrollTop en douceur. Tombe naturellement juste :
  //  - début de parcours : scrollTop bute à 0 → la flèche descend du haut vers 1/3 ;
  //  - régime établi      : flèche figée à 1/3, la FT défile ;
  //  - fin de parcours    : scrollTop bute à scrollMax → la flèche repart vers le bas.
  // Marche en GPS (flèche affichée) ET horaire (position rouge, masquée hors test).
  // On respecte le scroll manuel (pause si isManualScrollRef) et l'auto-scroll OFF.
  useEffect(() => {
    if (!FT_PINNED_SCROLL) return;
    let raf = 0;
    let running = true;
    // Position CONTENU LISSÉE : on lisse la POSITION (pas le scrollTop). Ainsi
    // scrollTop = displayY − H/3 (direct) garde la flèche EXACTEMENT à 1/3
    // (= displayY − scrollTop), et le contenu glisse en douceur car displayY
    // glisse en douceur. En début/fin (scroll borné), la flèche descend/remonte.
    let displayY: number | null = null;

    const loop = () => {
      if (!running) return;
      const c = scrollContainerRef.current;
      const trueY = trainContentYRef.current;
      if (
        c &&
        autoScrollEnabledRef.current &&
        !isManualScrollRef.current &&
        trueY != null
      ) {
        const H = c.clientHeight;
        // Resync immédiat si saut énorme (seek replay, changement de train…).
        if (displayY == null || Math.abs(trueY - displayY) > H * 1.5) {
          displayY = trueY;
        } else {
          displayY += (trueY - displayY) * FT_SCROLL_EASE;
        }

        const maxScroll = Math.max(0, c.scrollHeight - H);
        const targetScroll = Math.max(
          0,
          Math.min(displayY - H * FT_PIN_FRACTION, maxScroll)
        );
        if (Math.abs(targetScroll - c.scrollTop) > 0.5) {
          isProgrammaticScrollRef.current = true;
          c.scrollTop = targetScroll;
        }

        // Flèche : position lissée − scroll → 1/3 en régime établi, descente
        // fluide en début/fin. Pilotée en DOM (pas de re-render à 60 fps).
        const arrowEl = pinnedArrowRef.current;
        if (arrowEl) {
          arrowEl.style.top = `${Math.round(displayY - c.scrollTop)}px`;
        }
      }

      // Scroll intelligent : calage des étiquettes, HORS du `if` ci-dessus. Il
      // doit valoir aussi quand la fiche est simplement consultée à la main,
      // train à l'arrêt ou parcours non lancé. L'appel sort immédiatement si le
      // `scrollTop` n'a pas bougé, donc une boucle permanente ne coûte rien.
      majEtiquettes();

      raf = requestAnimationFrame(loop);
    };

    raf = requestAnimationFrame(loop);
    return () => {
      running = false;
      cancelAnimationFrame(raf);
    };
  }, []);


  

  // Dernière position GPS reçue (mémorisée pour les futurs calculs)
  const lastGpsPositionRef = React.useRef<GpsPosition | null>(null);
  // 11/11 — la recherche de gare proche (findNearestCommercialStopRowIndex) vit dans l'effet
  // GPS ; le filet du premier Play (autre effet) y accède par cette référence.
  const findNearestStopRef = React.useRef<
    ((pk: number, maxDeltaKm: number, opts?: { includeDepartureOnly?: boolean }) => { rowIndex: number; deltaKm: number } | null) | null
  >(null);
  // ===== DEBUG: suivre la vraie "ligne active" utilisée par le scroll =====
  useEffect(() => {
    const w = window as any;
    if (!Array.isArray(w.__ftActiveTrace)) w.__ftActiveTrace = [];

    w.__ftActiveTrace.push({
      at: Date.now(),
      activeRowIndex,
      selectedRowIndex,
      referenceMode: referenceModeRef.current,
      autoScrollEnabled: autoScrollEnabledRef.current,
      gpsStateUi,
    });

    if (w.__ftActiveTrace.length > 80) {
      w.__ftActiveTrace.splice(0, w.__ftActiveTrace.length - 80);
    }
  }, [activeRowIndex]);

  // ===== GPS quality (fresh + freeze) =====
  type GpsState = "RED" | "ORANGE" | "GREEN";

  const gpsStateRef = React.useRef<GpsState>("RED");

  // 🔊 Emission continue vers TitleBar (évite PK "bloqué" quand l'état reste GREEN)
  const lastGpsStateEmitPkRef = React.useRef<number | null>(null);
  const lastGpsStateEmitAtRef = React.useRef<number>(0);
  const GPS_STATE_EMIT_MIN_INTERVAL_MS = 800; // throttle (ms)

  // Pour détecter une position "fraîche"
  const lastGpsSampleAtRef = React.useRef<number>(0);

  // Dernier s_km GPS connu (pour garde-fou tunnel : bloquer le mode GPS en zone tunnel)
  const lastGpsSKmRef = React.useRef<number | null>(null);

  // Pour détecter un PK figé
  const lastPkRef = React.useRef<number | null>(null);
  const lastPkChangeAtRef = React.useRef<number>(0);

  // Pour détecter un lat/lon figé = immobilité RÉELLE du train (#20).
  // Permet de distinguer "arrêt" (lat/lon figés) de "PK coincé train roulant" (lat/lon qui bougent).
  const lastLatRef = React.useRef<number | null>(null);
  const lastLonRef = React.useRef<number | null>(null);
  const lastLatLonChangeAtRef = React.useRef<number>(0);
  // Garde "une seule évaluation d'arrêt GPS par épisode d'immobilité" (réarmé quand le train rebouge).
  const gpsArretEvaluatedRef = React.useRef<boolean>(false);
  // 10/10 — instant du PREMIER rejet « approche trop rapide » de l'épisode d'immobilité.
  // Au-delà de GPS_ARRET_DWELL_MS d'immobilité avec des fixes frais et précis, on arme
  // quand même : un train qui ne bouge pas depuis 20 s avec un GPS qui parle n'est pas un
  // gel de tunnel. Constaté le 10/10 (9710) : arrêt de 292 s en pleine ligne jamais détecté,
  // parce que les 8 s de freinage précédant l'immobilisation faisaient 28 km/h de moyenne
  // (seuil 12) et qu'on n'évaluait qu'UNE fois par épisode.
  const gpsArretDwellSinceRef = React.useRef<number | null>(null);
  // s_km du dernier arrêt armé : garde-fou anti double-détection "au même endroit" (#20)
  // (sortie lente de gare / micro-arrêts sur aiguilles).
  const lastArretSKmRef = React.useRef<number | null>(null);
  // Historique court des fix (≤16 s) pour évaluer l'APPROCHE (vitesse + précision) avant un gel (#20).
  const recentFixesRef = React.useRef<Array<{ ms: number; lat: number; lon: number; acc: number | null }>>([]);

  // ===== 20/11 — FLUX GPS (9712 du 20/11, La Sagrera ; 39819 et 9709 du 12/11, fantômes) =====
  // Une position ISOLÉE ne prouve rien (l'iPad rejoue sa dernière position après un silence,
  // 1-5 m près, précision 34-115 m) ; un FLUX de positions précises vaut même en zone tunnel
  // (La Sagrera : gare souterraine à flancs ouverts, flux de 700 m à 6-30 m sur 11 parcours / 13).
  //  - cadence : ≥ GPS_FLUX_MIN_FIXES positions dans la fenêtre de recentFixesRef (16 s) ;
  //  - stable  : cadence ET chaque position ≤ GPS_FLUX_MAX_ACC_M ;
  //  - précis  : stable ET EN MOUVEMENT (dernier déplacement lat/lon ≥ GPS_LATLON_MOVE_M il y a
  //    moins de GPS_FLUX_MOVE_MS). Une position gelée à la tête d'un tunnel, même précise et
  //    cadencée, ne doit pas prolonger le mode GPS (cas 3 du #20) : la zone reprend la main 10 s
  //    après le gel, en même temps que pk_frozen_orange.
  // Le flux n'arme JAMAIS d'arrêt en zone tunnel : rejoué sur le 39819 du 12/11, un flux stable à
  // 10 km/h gelé à l'entrée de Torrassa passait l'approche et armait un faux arrêt. Un train arrêté
  // sous flux en zone (La Sagrera) repasse donc à l'horaire 10 s après l'immobilisation, comme à Sants.
  // Évalué à chaque fix ; périmé après GPS_FLUX_STALE_MS (le watchdog n'a pas de fix neuf).
  const GPS_FLUX_MIN_FIXES = 8;
  const GPS_FLUX_MAX_ACC_M = 30;
  const GPS_FLUX_STALE_MS = 4000;
  const GPS_FLUX_MOVE_MS = 10000;
  const gpsFluxRef = React.useRef<{ cadence: boolean; precise: boolean; atMs: number }>({
    cadence: false,
    precise: false,
    atMs: 0,
  });
  const tunnelFluxOverrideRef = React.useRef<string | null>(null); // zone où le flux l'emporte (journal)
  /** Volet 3 — cadence seule : l'« arrêt sous bon GPS » exige un flux, pas une position isolée. */
  const gpsFluxCadence = (nowMs: number) =>
    gpsFluxRef.current.cadence && nowMs - gpsFluxRef.current.atMs <= GPS_FLUX_STALE_MS;
  /** Volet 2 — flux précis : stable ET en mouvement. Efface le garde-fou tunnel (état, mode, PK). */
  const gpsFluxPrecise = (nowMs: number) =>
    gpsFluxRef.current.precise &&
    nowMs - gpsFluxRef.current.atMs <= GPS_FLUX_STALE_MS &&
    lastLatLonChangeAtRef.current > 0 &&
    nowMs - lastLatLonChangeAtRef.current <= GPS_FLUX_MOVE_MS;
  /** Zone tunnel STRICTE effective (état, mode, PK émis) : null si un flux précis persiste. */
  const inTunnelStrictNow = (nowMs: number) =>
    !gpsFluxPrecise(nowMs) && tunnelZoneAtStrict(lastGpsSKmRef.current) != null;

  // Garde "une seule évaluation ARRÊT par épisode de figeage".
  // Évite la race watchdog/gps:position : peu importe quel chemin bascule en RED
  // en premier, l'évaluation ARRÊT se fait une fois quand le PK est figé-rouge,
  // puis se réarme dès que le PK rebouge.
  const freezeArretEvaluatedRef = React.useRef<boolean>(false);

  // ===== Anti "faux arrêt figé" (log 9705 du 2026-07-20) =====
  // Dernière gare dont on a CONFIRMÉ le départ : interdit de re-poser un standby dessus
  // tant qu'on ne s'en est pas suffisamment éloigné.
  const lastDepartedRowRef = React.useRef<number | null>(null);
  const lastDepartedSKmRef = React.useRef<number | null>(null);
  // Standby posé AUTOMATIQUEMENT par le chemin freeze-red : doit pouvoir se relâcher tout seul.
  const autoStandbyFromFreezeRef = React.useRef<{ rowIndex: number; sKm: number } | null>(null);

  // ===== #21b : SEEK replay → repartir d'un état GPS propre =====
  // Un saut d'horloge rendrait figeage/fraîcheur/approche incohérents (faux arrêt/standby).
  // On vide les compteurs transitoires ; le 1er fix rejoué par le catch-up (émis juste
  // après replay:seek) réinitialise tout. NE PAS toucher la position/sélection horaire ici.
  useEffect(() => {
    const onReplaySeek = () => {
      lastPkRef.current = null;
      lastPkChangeAtRef.current = 0;
      lastLatRef.current = null;
      lastLonRef.current = null;
      lastLatLonChangeAtRef.current = 0;
      gpsArretEvaluatedRef.current = false;
      gpsArretDwellSinceRef.current = null;
      freezeArretEvaluatedRef.current = false;
      lastArretSKmRef.current = null;
      recentFixesRef.current = [];
    };
    window.addEventListener("replay:seek", onReplaySeek as EventListener);
    return () => window.removeEventListener("replay:seek", onReplaySeek as EventListener);
  }, []);

  // ===== Watchdog GPS : re-évalue l'état même s'il n'y a plus d'events gps:position =====
  useEffect(() => {
    const WATCHDOG_INTERVAL_MS = 1000;

    const tick = () => {
      const last = lastGpsPositionRef.current;
      if (!last) return;

      const nowTs = Date.now();

      // timestamp de référence du dernier échantillon connu
      const sampleTs =
        lastGpsSampleAtRef.current > 0
          ? lastGpsSampleAtRef.current
          : typeof (last as any).timestamp === "number"
          ? (last as any).timestamp
          : 0;

      if (!sampleTs) return;

      const hasGpsFix =
        typeof (last as any).lat === "number" &&
        typeof (last as any).lon === "number";

      const onLine = !!(last as any).onLine;

      const ageSec = Math.max(0, (nowTs - sampleTs) / 1000);
      const isStale = ageSec > GPS_FRESH_SEC;

      const pkRaw = (last as any).pk as number | null | undefined;
      const pkFinite =
        typeof pkRaw === "number" && Number.isFinite(pkRaw) ? pkRaw : null;

      const accuracyM =
        typeof (last as any).accuracy === "number" &&
        Number.isFinite((last as any).accuracy)
          ? (last as any).accuracy
          : null;

      const hasAcceptableAccuracy =
        accuracyM == null || accuracyM <= GPS_MAX_ACCURACY_M;

      const pkFreezeElapsedMs =
        hasGpsFix &&
        onLine &&
        pkFinite != null &&
        lastPkChangeAtRef.current > 0
          ? nowTs - lastPkChangeAtRef.current
          : 0;

      const pkFrozenOrange = pkFreezeElapsedMs >= GPS_FREEZE_WINDOW_MS;
      const pkFrozenRed = pkFreezeElapsedMs >= GPS_FREEZE_TO_RED_MS;

      // si le garde-fou "saut de PK" est actif, on reste en RED
      const pkIncoherentNow = pkJumpGuardActiveRef.current === true;

      const hasUsablePk = pkFinite != null;

      // --- Arrêt (#20) : immobilité réelle (lat/lon figés) + bon GPS ---
      // Un PK figé ne doit PAS dégrader si le train est juste à l'arrêt sous bon GPS.
      const latLonFreezeElapsedMs =
        hasGpsFix && lastLatLonChangeAtRef.current > 0
          ? nowTs - lastLatLonChangeAtRef.current
          : 0;
      const latLonFrozen = latLonFreezeElapsedMs >= GPS_STOP_CONFIRM_MS;
      const gpsQualityGood =
        hasGpsFix && onLine && !isStale && hasUsablePk && hasAcceptableAccuracy && !pkIncoherentNow;
      const accGoodForStop = accuracyM != null && accuracyM <= GPS_ARRET_MAX_ACCURACY_M;
      // 20/11 — une position isolée après un silence (fantôme iPad) ne vaut pas un arrêt : cadence exigée.
      const isStop = gpsQualityGood && accGoodForStop && latLonFrozen && gpsFluxCadence(nowTs);

      const reasonCodes: string[] = [];
      if (!hasGpsFix) reasonCodes.push("no_fix");
      if (hasGpsFix && !onLine) reasonCodes.push("off_line");
      if (hasGpsFix && onLine && isStale) reasonCodes.push("stale_fix");
      if (hasGpsFix && onLine && !isStale && !hasUsablePk) {
        reasonCodes.push("no_usable_pk");
      }
      if (hasGpsFix && onLine && !isStale && !hasAcceptableAccuracy) {
        reasonCodes.push("poor_accuracy");
      }
      if (pkIncoherentNow) reasonCodes.push("pk_jump_guard");
      if (pkFrozenRed) reasonCodes.push("pk_frozen_red");
      else if (pkFrozenOrange) reasonCodes.push("pk_frozen_orange");
      reasonCodes.push("watchdog");

      // -------------------------
      // 1) Calcul état de base
      // -------------------------
      let nextState: GpsState = "RED";

      if (!hasGpsFix) {
        nextState = "RED";
      } else if (pkFrozenRed && !isStop) {
        nextState = "RED";
      } else if (
        pkIncoherentNow ||
        !onLine ||
        isStale ||
        (pkFrozenOrange && !isStop) ||
        !hasUsablePk ||
        !hasAcceptableAccuracy
      ) {
        nextState = "ORANGE";
      } else {
        nextState = "GREEN";
      }

      // -------------------------
      // 2) ORANGE -> RED global (chrono)
      // -------------------------
      if (nextState === "ORANGE") {
        if (orangeToRedStartedAtRef.current == null) {
          orangeToRedStartedAtRef.current = nowTs;
          logTestEvent("gps:orange-to-red:start", {
            startedAt: nowTs,
            timeoutMs: ORANGE_TIMEOUT_MS,
            reasonCodes,
            source: "watchdog",
          });
        } else {
          const startedAt = orangeToRedStartedAtRef.current;
          const elapsedMs = Math.max(0, nowTs - startedAt);

          if (elapsedMs >= ORANGE_TIMEOUT_MS) {
            nextState = "RED";
            reasonCodes.push("orange_timeout");

            logTestEvent("gps:orange-to-red:fire", {
              startedAt,
              nowTs,
              elapsedMs,
              timeoutMs: ORANGE_TIMEOUT_MS,
              reasonCodes,
              source: "watchdog",
            });

            // reset chrono pour éviter de refire en boucle
            orangeToRedStartedAtRef.current = null;
          }
        }
      } else {
        if (orangeToRedStartedAtRef.current != null) {
          const startedAt = orangeToRedStartedAtRef.current;
          const elapsedMs = Math.max(0, nowTs - startedAt);

          logTestEvent("gps:orange-to-red:stop", {
            startedAt,
            nowTs,
            elapsedMs,
            timeoutMs: ORANGE_TIMEOUT_MS,
            newState: nextState,
            source: "watchdog",
          });

          orangeToRedStartedAtRef.current = null;
        }
      }

      // -------------------------
      // 3) Emission vers TitleBar (throttle)
      // -------------------------
      const emitGpsState = (forced: boolean) => {
        // Garde-fou tunnel : ne pas émettre GREEN ni PK en zone tunnel
        const inTunnelNow = inTunnelStrictNow(nowTs);   // 01/10 — bornes strictes ; 20/11 — effacée par un flux précis
        const pkForUi = nextState === "GREEN" && !inTunnelNow ? pkFinite : null;

        const lastEmitAt = lastGpsStateEmitAtRef.current;
        const lastEmitPk = lastGpsStateEmitPkRef.current;

        const pkChanged =
          pkForUi != null &&
          (lastEmitPk == null || Math.abs(pkForUi - lastEmitPk) >= 0.05);

        const timeOk = nowTs - lastEmitAt >= GPS_STATE_EMIT_MIN_INTERVAL_MS;

        if (!forced && !pkChanged && !timeOk) return;

        lastGpsStateEmitAtRef.current = nowTs;
        lastGpsStateEmitPkRef.current = pkForUi;

        // Mode ARRÊT : émettre "ARRET" dès qu'un arrêt GPS est armé (isStop vert ou freeze rouge)
        // En tunnel : forcer ORANGE pour éviter un flash vert parasite
        const emitState =
          stationArretRef.current != null ? "ARRET"
          : inTunnelNow && nextState === "GREEN" ? "ORANGE"
          : nextState;

        window.dispatchEvent(
          new CustomEvent("lim:gps-state", {
            detail: {
              state: emitState,
              reasonCodes,
              pk: pkForUi,
              pkRaw: pkRaw ?? null,
              hasFix: hasGpsFix,
              onLine,
              isStale,
              ageSec,
            },
          })
        );
      };

      const prevState = gpsStateRef.current;
      // En mode ARRÊT gare : pas de RED (couperait le GPS).
      // En zone tunnel : pas de GREEN (retour GPS fugitif = parasite).
      const effectiveNextState =
        stationArretRef.current != null && nextState === "RED" ? "GREEN"
        : inTunnelStrictNow(nowTs) && nextState === "GREEN" ? "ORANGE"   // 08/11 — strict (= pastille) ; 20/11 — sauf flux précis
        : nextState;

      if (prevState !== effectiveNextState) {
        gpsStateRef.current = effectiveNextState;

        emitGpsState(true);

        logTestEvent("gps:state-change:watchdog", {
          prevState,
          nextState,
          reasonCodes,
          ageSec,
          pk: pkFinite,
          pkRaw: pkRaw ?? null,
          onLine,
          hasFix: hasGpsFix,
          isStale,
          gpsFreshSec: GPS_FRESH_SEC,
          gpsFreezeWindowMs: GPS_FREEZE_WINDOW_MS,
          gpsFreezeToRedMs: GPS_FREEZE_TO_RED_MS,
          gpsFreezePkDeltaKm: GPS_FREEZE_PK_DELTA_KM,
          orangeTimeoutMs: ORANGE_TIMEOUT_MS,
        });
      } else {
        if (nextState === "GREEN" || effectiveNextState === "GREEN") {
          emitGpsState(false);
        }
      }

      // -------------------------
      // 4) Règle HORAIRE/GPS même sans events GPS
      // -------------------------
      const stateNow = gpsStateRef.current;
      const currentMode = referenceModeRef.current;

      // ✅ GPS passif : GREEN ne bascule la FT en GPS que si l'autoscroll est engagé.
      const gpsModeAllowed = autoScrollEnabledRef.current;
      // Garde-fou tunnel : bloquer le GPS tant que le dernier s_km connu est dans une zone tunnel
      // 08/11 — bornes STRICTES pour le MODE (décision du 01/10) ; la marge de 150 m reste aux garde-fous.
      const inTunnelZone = inTunnelStrictNow(nowTs); // 20/11 — un flux précis rend le mode GPS même en zone tunnel
      const nextMode: ReferenceMode =
        stateNow === "GREEN" && gpsModeAllowed && !inTunnelZone ? "GPS" : "HORAIRE";

      if (currentMode !== nextMode) {
        referenceModeRef.current = nextMode;
        setReferenceMode(nextMode);

        logTestEvent("gps:mode-change:watchdog", {
          prevMode: currentMode,
          nextMode,
          reason: "gps_state_watchdog",
          state: stateNow,
          reasonCodes,
          ageSec,
          pkRaw: pkRaw ?? null,
          pkUsed: pkFinite,
          onLine,
          hasFix: hasGpsFix,
          isStale,
        });
      }
    };

    const id = window.setInterval(tick, WATCHDOG_INTERVAL_MS);


    return () => {
      window.clearInterval(id);
    };
  }, []);

  // Réglages (ajustables)
  const GPS_FRESH_SEC = 8; // si l'échantillon est plus vieux -> pas "green"
  const GPS_MAX_ACCURACY_M = 300; // précision > 300 m => ORANGE
  const GPS_FREEZE_WINDOW_MS = 10_000; // PK inchangé trop longtemps -> ORANGE
  const GPS_FREEZE_PK_DELTA_KM = 0.02; // 0.02 km = 20 m
  const GPS_LATLON_MOVE_M = 15; // déplacement lat/lon < 15 m => immobile (détection arrêt #20)
  // Confirmation d'arrêt (#20) : DOIT être < GPS_FREEZE_WINDOW_MS pour que "rester vert"
  // s'établisse AVANT le moindre passage orange du PK figé (évite un flash orange à l'arrêt).
  const GPS_STOP_CONFIRM_MS = 8_000;
  const GPS_ARRET_REARM_MIN_KM = 0.3; // ne pas réarmer un arrêt à moins de 300 m du précédent (#20)
  // 30/09 — un « premier mouvement » qui n'est pas suivi d'un autre pas dans ce delai
  // etait une oscillation GPS (25 m entre deux points du ruban, train a l'arret) :
  // le pas suivant redevient LE premier mouvement. Sans ca, le depart de Perpignan
  // du 30/09 a ete date 3 min 09 trop tot (confirmationLagMs: 189000).
  const GPS_ARRET_FIRST_MOVE_STALE_MS = 30000;
  // Standby "gare" auto (chemin freeze-red) : distance à parcourir avant de pouvoir le re-poser
  // sur une gare dont on vient de confirmer le départ (log 9705 : re-posé à 938 m de Figueres).
  const STANDBY_REARM_MIN_KM = 3.0;
  const GPS_STOP_DECEL_MAX_KMH = 12; // approche: vitesse max (décél vers ~0) pour valider un arrêt (#20)
  const GPS_ARRET_DWELL_MS = 20_000; // 10/10 — immobilité (fixes vivants) qui vaut approche, cf. gpsArretDwellSinceRef
  const GPS_STOP_APPROACH_ACC_MAX_M = 18; // approche: précision max (rejette la dégradation type tunnel) (#20)
  const GPS_ARRET_DEPARTURE_MAX_KM = 0.5; // reprise au-delà => c'était un tunnel, pas un arrêt → annuler sans recalage (#20)

  const ORANGE_TIMEOUT_MS = 20_000; // 20s après ORANGE
  // PK figé : ORANGE à 10s, puis RED à 30s (10s + 20s)
  const GPS_FREEZE_TO_RED_MS = GPS_FREEZE_WINDOW_MS + ORANGE_TIMEOUT_MS;

  // Si le PK figé est proche (<= 1 km) d’une gare commerciale => standby auto
  const STATION_PROX_KM = 1.0;
  // Précision GPS max pour activer le mode ARRÊT GPS (sinon : standby horaire classique)
  const GPS_ARRET_MAX_ACCURACY_M = 200;
  // Précision GPS max pour autoriser un RECALAGE DU DELTA (delta affiché + base horaire).
  // En souterrain, le GPS relayé par antennes donne une position FAUSSE à mauvaise précision
  // (ex. La Sagrera recalée à pk 627.7 / acc 279m alors que le train était à 629.1).
  // 50 m sépare nettement le vrai fix (~3m) du relais souterrain (74-335m).
  const GPS_RECALAGE_MAX_ACCURACY_M = 50;

  // État "GPS OK" (fix + sur la ligne) pour l'hystérésis
  const gpsHealthyRef = React.useRef<boolean>(false);

  // ===== Garde-fou "saut de PK" (PK incohérent) =====
  // Dernier PK jugé "cohérent" (référence pour détecter un saut)
  const lastCoherentPkRef = React.useRef<number | null>(null);
  const lastCoherentTsRef = React.useRef<number>(0);

  // Quand un saut est détecté, on active une phase ORANGE et on ignore le PK
  // jusqu’à ce qu’on retrouve un PK cohérent par rapport au PK de référence.
  const pkJumpGuardActiveRef = React.useRef<boolean>(false);
  const pkJumpGuardBasePkRef = React.useRef<number | null>(null);
  const pkJumpGuardBaseTsRef = React.useRef<number>(0);

  // Tolérances (généreuses) pour ne bloquer que les gros sauts non physiques
  const GPS_JUMP_BASE_TOLERANCE_KM = 0.8; // tolérance fixe (km)
  const GPS_JUMP_MAX_SPEED_KMH = 420; // plafond vitesse plausible (km/h) pour tolérance dynamique
  const GPS_JUMP_MIN_ELAPSED_SEC = 1.0; // ignore la détection si delta t trop faible

  // ===== Cohérence sens attendu (train) vs sens observé GPS =====
  const DIR_MIN_DELTA_KM = 0.02; // ignore les micro-variations (<20 m)
  const DIR_WINDOW_MS = 15_000; // fenêtre glissante
  const DIR_MIN_SAMPLES = 6; // nombre minimal d'échantillons qualifiés
  const DIR_MISMATCH_MIN_RATIO = 0.8; // % d'échantillons en sens opposé pour alerter
  const DIR_MISMATCH_COOLDOWN_MS = 30_000; // anti-spam

  // Timer en cours pour le passage différé en mode HORAIRE
  const orangeTimeoutRef = React.useRef<number | null>(null);


  // Timestamp de démarrage de l’hystérésis ORANGE (pour calcul remaining/elapsed)
  const orangeTimeoutStartedAtRef = React.useRef<number | null>(null);

  // ✅ ORANGE -> RED (général) : si on reste ORANGE trop longtemps (quelque soit la cause)
const orangeToRedTimerRef = React.useRef<number | null>(null);
const orangeToRedStartedAtRef = React.useRef<number | null>(null);
  // ===== DEBUG GPS (pour throttler les logs) =====
  const gpsDebugRef = React.useRef<{
    lastLogTs: number;
    lastNet: any;
    lastAcceptedMode: any;
    lastPkRaw: number | null;
  }>({
    lastLogTs: 0,
    lastNet: null,
    lastAcceptedMode: null,
    lastPkRaw: null,
  });

  // Suivi du scroll manuel pendant que le mode horaire est actif
  const isManualScrollRef = React.useRef(false);
  const manualScrollTimeoutRef = React.useRef<number | null>(null);
  // 10/10 — animation du retour « ressort » (rAF), annulable par un nouveau scroll manuel.
  const ressortAnimRef = React.useRef<number | null>(null);
  const RESSORT_DUREE_MS = 1500;
  const lastAutoScrollTopRef = React.useRef<number | null>(null);
  const isProgrammaticScrollRef = React.useRef(false);
  const forceRealignOnResumeRef = React.useRef(false);

  useEffect(() => {
      // ===== GARDE-FOU "SAUT DE PK" =====
      // Objectif : si un saut énorme arrive, on ne pilote plus la FT avec ce PK.
      // On force ORANGE et on attend de retrouver une cohérence.
      const speedKmPerSec = GPS_JUMP_MAX_SPEED_KMH / 3600;

      const lastCoherentPk = lastCoherentPkRef.current;    function handlerAutoScroll(e: any) {
      const detail = e?.detail ?? {};
      const enabled = !!detail.enabled;
      const standby = !!detail.standby;
      // ⚠️ 19/08 — NATURE DE L'ENTREE EN STAND-BY. C'est elle, et non la nature de
      // l'arret, qui decide du libelle de sortie : entree AUTOMATIQUE = le train
      // s'est arrete ou va partir, on confirme un depart ; entree MANUELLE = le
      // conducteur a choisi une ligne, on recale une position. Defaut 'auto' :
      // seul le clic sur une ligne est manuel, et il le declare explicitement.
      const origine: "auto" | "manuel" = detail.origine === "manuel" ? "manuel" : "auto";

      // Gel de la position, posé AVANT toute branche (même principe que
      // `useTrainDist.ts`) : un cas non couvert plus bas fige quand même le tick.
      if (enabled && standby) inStandbyRef.current = true;
      if (enabled && !standby) inStandbyRef.current = false;
      if (!enabled) inStandbyRef.current = false;

      // 🎯 Cas spécial : 1er clic sur Play -> Standby initial + sélection 1ʳᵉ ligne
      if (enabled && standby && !initialStandbyDoneRef.current) {
        const idx = firstNonNoteIndexRef.current;
        if (typeof idx === "number" && idx >= 0) {
          initialStandbyDoneRef.current = true;

          // ⚠️ 21/08 — RÈGLE MÉTIER : ON N'ENTRE EN STAND-BY QU'EN MODE HORAIRE.
          // Le stand-by veut dire « l'application ne sait pas où tu es, confirme-le ».
          // Sous GPS elle le sait : c'est la détection d'arrêt qui doit prendre le
          // relais, et le départ réel qui la lève. Ce bloc ne testait pas le mode :
          // au départ de Perpignan, sous GPS, il posait quand même un stand-by dont
          // rien ne pouvait sortir — la levée sur passage en GPS est conditionnée à
          // un verrou nul, or ce bloc venait de le poser. Constaté en ligne le 20/08
          // sur le 9715 : 2 min 48 de stand-by, terminé à la main.
          // On consomme quand même le « premier Play » (`initialStandbyDoneRef`),
          // sinon un stand-by automatique ultérieur retomberait dans cette branche
          // et poserait un stand-by initial en pleine voie.
          // ⚠️ La condition porte sur l'ETAT DU GPS, PAS sur le mode de référence.
          // Le mode ne devient "GPS" qu'une fois l'autoscroll engagé
          // (`gpsModeAllowed = autoScrollEnabledRef.current`, cf. le handler
          // `lim:gps-state`) — or c'est ce Play-ci qui l'engage. Au moment où on
          // teste, le mode vaut donc TOUJOURS "HORAIRE", et une condition sur lui
          // serait inerte. L'indicateur GPS, lui, peut être vert avant le Play :
          // c'est le « GPS passif » décrit dans ce même handler.
          // Garde-fou tunnel repris à l'identique : vert en zone tunnel = on
          // force l'horaire, donc le stand-by garde tout son sens.
          // NB 01/10 — `gpsStateRef` porte l'état BRUT du watchdog (`effectiveNextState`),
          // jamais "ARRET" : "ARRET" n'existe que dans l'événement lim:gps-state émis vers
          // l'UI quand un arrêt est armé. Un arrêt armé à l'origine (gare reconnue depuis
          // le 30/09) laisse donc bien ce test à "GREEN" — vérifié sur le journal du 30/09
          // (`ui:standby:skipped-gps gpsState: "GREEN"` avec un arrêt armé à 18:05:07).
          const gpsVertAvantPlay =
            gpsStateRef.current === "GREEN" &&
            tunnelZoneAt(lastGpsSKmRef.current) == null;

          if (gpsVertAvantPlay) {
            setAutoScrollEnabled(true);
            inStandbyRef.current = false;
            logTestEvent("ui:standby:skipped-gps", {
              rowIndex: idx,
              reason: "gps_green_before_play",
              gpsState: gpsStateRef.current,
            });
            window.dispatchEvent(
              new CustomEvent("lim:hourly-mode", {
                detail: { enabled: true, standby: false },
              })
            );

            // ── FILET ────────────────────────────────────────────────────────
            // Toutes les conditions sont RÉ-ÉVALUÉES à l'échéance : le filet ne
            // se déclenche que si rien n'a pris le relais. Pas besoin de
            // l'annuler depuis les autres chemins — il s'annule tout seul.
            const sKmAuPlay = lastGpsSKmRef.current;
            if (filetStandbyTimerRef.current != null) {
              window.clearTimeout(filetStandbyTimerRef.current);
            }
            filetStandbyTimerRef.current = window.setTimeout(() => {
              filetStandbyTimerRef.current = null;

              const arretArme = stationArretRef.current !== null;
              const dejaStandby = standbyLockedRowRef.current !== null;
              const sKmNow = lastGpsSKmRef.current;
              const aBouge =
                typeof sKmNow === "number" &&
                typeof sKmAuPlay === "number" &&
                Math.abs(sKmNow - sKmAuPlay) > 0.075;

              if (arretArme || dejaStandby || aBouge) {
                logTestEvent("ui:standby:filet-inutile", {
                  arretArme,
                  dejaStandby,
                  aBouge,
                  sKmAuPlay,
                  sKmNow,
                });
                return;
              }

              // 11/11 — Ligne du stand-by : la GARE OÙ EST LE TRAIN d'après le GPS (à moins
              // de STATION_PROX_KM, origine comprise), et seulement à défaut la ligne
              // d'origine. 9712 du 11/11 : Play train arrêté à Figueres après un
              // redémarrage de l'application → stand-by posé sur Perpignan.
              const pkNow = lastGpsPositionRef.current?.pk;
              const gare =
                findNearestStopRef.current && typeof pkNow === "number" && Number.isFinite(pkNow)
                  ? findNearestStopRef.current(pkNow, STATION_PROX_KM, { includeDepartureOnly: true })
                  : null;
              const rowStandby = gare ? gare.rowIndex : idx;
              logTestEvent("ui:standby:filet-declenche", {
                rowIndex: rowStandby,
                origineRow: idx,
                gareRow: gare?.rowIndex ?? null,
                gareDeltaKm: gare?.deltaKm ?? null,
                pkNow: typeof pkNow === "number" ? pkNow : null,
                delaiMs: FILET_STANDBY_MS,
                sKmAuPlay,
                sKmNow,
                gpsState: gpsStateRef.current,
              });
              setSelectedRowIndex(rowStandby);
              standbyLockedRowRef.current = rowStandby;
              skipInitialStandbyRecalibrationRef.current = true;
              inStandbyRef.current = true;
              window.dispatchEvent(
                new CustomEvent("lim:hourly-mode", {
                  detail: { enabled: true, standby: true, origine: "auto" },
                })
              );
            }, FILET_STANDBY_MS);

            return;
          }

          console.log(
            "[FT] Premier Play reçu, passage en Standby initial sur la ligne",
            idx
          );

          // Sélection visuelle (cadre rouge)
          setSelectedRowIndex(idx);
          // ✅ On verrouille la ligne de standby (le delta sera calculé à la sortie, pas ici)
          standbyLockedRowRef.current = idx;
          // Bug 1 fix : bloquer le recalcul delta que le useEffect déclencherait sinon
          skipInitialStandbyRecalibrationRef.current = true;

          // Standby initial : l'autoscroll reste engagé, mais en pause sur la première ligne
setAutoScrollEnabled(true);

          inStandbyRef.current = true;   // stand-by initial : position gelée
          // On signale à la TitleBar qu'on est en mode horaire Standby (🕑 orange)
          window.dispatchEvent(
            new CustomEvent("lim:hourly-mode", {
detail: { enabled: true, standby: true, origine: "auto" },
            })
          );

          return;
        }
      }

      // ✅ Reprise explicite depuis le bouton Play :
      // - on repart de la ligne verrouillée si elle existe
      // - on enlève le clignotement rouge
      // - on relance l'auto-scroll
      if (enabled && !standby) {
        const resumeRowIndex =
          standbyLockedRowRef.current != null &&
          Number.isFinite(standbyLockedRowRef.current)
            ? standbyLockedRowRef.current
            : recalibrateFromRowRef.current != null &&
              Number.isFinite(recalibrateFromRowRef.current)
            ? recalibrateFromRowRef.current
            : null;

        // Départ/reprise : on remet l'ancre empirique à null pour qu'elle se re-pose sur l'instant
        // réel de départ (et non sur l'armement de l'auto-scroll). C'est le BLOC position (qui a le
        // rawEntries À JOUR, contrairement à ce handler dont la closure est figée au 1er rendu) qui
        // la repose. Le flag dit si on est à l'ORIGINE du parcours (Barcelone) : seul ce cas autorise
        // le repli "origine" ; ailleurs (gare en cours, ex. Girona) c'est le GPS qui (ré)ancre.
        empiricalAnchorVertRef.current = null;
        empiricalResumeAtOriginRef.current = (resumeRowIndex == null || resumeRowIndex === 0);

        if (resumeRowIndex != null) {
          logTestEvent("ui:standby:resume", {
            rowIndex: resumeRowIndex,
            hora: resolveHoraForRowIndex(resumeRowIndex) || null,
            pk: rawEntries[resumeRowIndex]?.pk ?? null,
            dependencia: rawEntries[resumeRowIndex]?.dependencia ?? null,
            source: "ft:auto-scroll-change",
          });

          recalibrateFromRowRef.current = resumeRowIndex;
          // N'avancer le "prochain arrêt" que si le standby venait d'une détection d'arrêt
          // (pas d'un standby manuel entre deux gares)
          // (Format 2026) Arrêt = arrivée et/ou départ, au lieu d'une durée COM > 0.
          const resumeEntry = rawEntries[resumeRowIndex] as any;
          const resumeIsStop =
            ((resumeEntry?.arrivee ?? "") as string).trim() !== "" ||
            ((resumeEntry?.depart ?? "") as string).trim() !== "";
          const wasAutoArret = stationArretRef.current != null || resumeIsStop;
          if (wasAutoArret) nextStopAnchorRowRef.current = resumeRowIndex;
          // Bug 2 fix : forcer le re-déclenchement du useEffect même si autoScrollEnabled
          // reste à true (le state ne changerait pas, l'effect ne se relancerait pas sinon)
          setRecalibrateTrigger(prev => prev + 1);
          setForceRealignTrigger(prev => prev + 1);
          setActiveRowIndex(resumeRowIndex);
          setSelectedRowIndex(null);
          forceRealignOnResumeRef.current = true;
          standbyLockedRowRef.current = null;
        }

        // Une reprise (manuelle ou auto) annule le suivi du standby automatique.
        autoStandbyFromFreezeRef.current = null;

        // Sortie de standby : toujours effacer le marqueur ARRÊT.
        // Le badge ARRÊT peut avoir été affiché soit par le mode GPS ARRET
        // (stationArretRef posé), soit par le fallback HORAIRE (stationArretRef
        // null mais badge affiché via lim:station-arret). On efface dans les
        // deux cas pour éviter que le mot ARRÊT reste figé après la reprise.
        stationArretRef.current = null;
        window.dispatchEvent(
          new CustomEvent("lim:station-arret", {
            detail: { active: false, source: "horaire_resume" },
          })
        );
      }

      console.log(
        "[FT] ft:auto-scroll-change reçu, enabled =",
        enabled,
        "/ standby =",
        standby
      );

      // 👉 Le bouton Play/Pause ne pilote QUE l'auto-scroll, pas le mode de référence
      setAutoScrollEnabled(enabled);

      // On informe la TitleBar de l'état horaire / standby
      window.dispatchEvent(
        new CustomEvent("lim:hourly-mode", {
          detail: { enabled, standby, origine },
        })
      );
    }

    window.addEventListener(
      "ft:auto-scroll-change",
      handlerAutoScroll as EventListener
    );

    return () => {
      if (filetStandbyTimerRef.current != null) {
        window.clearTimeout(filetStandbyTimerRef.current);
        filetStandbyTimerRef.current = null;
      }
      window.removeEventListener(
        "ft:auto-scroll-change",
        handlerAutoScroll as EventListener
      );
    };
  }, []);

  // 23/10 — STAND-BY MANUEL DEPUIS LA VUE HORIZONTALE (tap sur un repère du ruban).
  // Même règle que le clic sur une ligne en vertical (handleBodyClick) : la ligne choisie est
  // VERROUILLÉE ici (standbyLockedRowRef / recalibrateFromRowRef) et c'est elle qui sert de
  // base au recalage à la reprise. Avant, seul le ruban (useTrainDist) connaissait ce
  // stand-by : la reprise recalait sur la dernière ligne GPS. Constaté sur le 97051 du
  // 23/10 à Girona (Bif. Girona-Mercaderies 09:34 pris au lieu de Girona 09:36 → retard
  // figé 73 min au lieu de 71). Règle du 21/08 conservée : rien sous GPS.
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail ?? {};
      const u =
        typeof d.pkInternal === "number" && Number.isFinite(d.pkInternal)
          ? (d.pkInternal as number)
          : null;
      if (u == null) return;
      if (referenceModeRef.current === "GPS") {
        logTestEvent("ui:standby:ignored-gps", { source: "fth:marker-tap", pkInternal: u });
        return;
      }
      if (!autoScrollEnabledRef.current) return;
      const entries = rawEntriesRef.current || [];
      let rowIndex: number | null = null;
      let best = Infinity;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i]?.isNoteOnly) continue;
        const ru = getRowU(entries[i]);
        if (ru == null) continue;
        const delta = Math.abs(ru - u);
        if (delta < best) {
          best = delta;
          rowIndex = i;
        }
      }
      if (rowIndex == null || best > 0.3) {
        logTestEvent("ui:standby:horizontal-row-not-found", {
          pkInternal: u,
          bestDeltaKm: Number.isFinite(best) ? best : null,
        });
        return;
      }
      const wasStandby = standbyLockedRowRef.current !== null;
      setSelectedRowIndex(rowIndex);
      setActiveRowIndex(rowIndex);
      recalibrateFromRowRef.current = rowIndex;
      standbyLockedRowRef.current = rowIndex;
      logTestEvent(wasStandby ? "ui:standby:move-selection" : "ui:standby:enter", {
        rowIndex,
        hora: d.hora ?? null,
        pk: entries[rowIndex]?.pk ?? null,
        dependencia: entries[rowIndex]?.dependencia ?? null,
        deltaKm: Math.round(best * 1000) / 1000,
        source: "fth:marker-tap",
      });
      if (!wasStandby) {
        inStandbyRef.current = true; // stand-by manuel : position gelée sur place
        window.dispatchEvent(
          new CustomEvent("lim:hourly-mode", {
            // Entrée MANUELLE : le bouton de la TitleBar affiche « Recaler ».
            detail: { enabled: true, standby: true, origine: "manuel" },
          })
        );
      }
    };
    window.addEventListener("lim:standby-manual-horizontal", handler as EventListener);
    return () =>
      window.removeEventListener("lim:standby-manual-horizontal", handler as EventListener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ✅ Sortie manuelle du mode ARRÊT GPS (tap sur l'icône ARRÊT dans TitleBar)
  useEffect(() => {
    const handler = () => {
      if (stationArretRef.current === null) return;
      logTestEvent("gps:arret:manual-exit", {
        frozenSKm: stationArretRef.current.frozenSKm,
        frozenRowIndex: stationArretRef.current.frozenRowIndex,
      });
      stationArretRef.current = null;
      window.dispatchEvent(
        new CustomEvent("lim:station-arret", {
          detail: { active: false, source: "manual" },
        })
      );
    };
    window.addEventListener("ft:station-arret-manual-exit", handler);
    return () => window.removeEventListener("ft:station-arret-manual-exit", handler);
  }, []);

  // 01/10 — REDÉMARRAGE À CHAUD (bouton des paramètres). Tout l'état de position repart de
  // zéro, comme après un STOP, mais le journal continue et le train est rechargé derrière.
  // Le Play virtuel qui suit repasse par le stand-by initial (initialStandbyDoneRef remis à
  // false), que la détection GPS verte saute aussitôt.
  // 18/10 — Aussi déclenché au choix d'un NOUVEAU train (TitleBar, source 'train-change') :
  // là, le delta de l'ancien train n'a aucun sens, on ne le conserve pas.
  useEffect(() => {
    const handler = (e: Event) => {
      const source = String((e as CustomEvent<any>)?.detail?.source ?? "");
      if (filetStandbyTimerRef.current != null) {
        window.clearTimeout(filetStandbyTimerRef.current);
        filetStandbyTimerRef.current = null;
      }
      initialStandbyDoneRef.current = false;
      inStandbyRef.current = false;
      standbyLockedRowRef.current = null;
      recalibrateFromRowRef.current = null;
      recalibrateAtTimeRef.current = null;
      skipInitialStandbyRecalibrationRef.current = false;
      stationArretRef.current = null;
      autoStandbyFromFreezeRef.current = null;
      empiricalAnchorVertRef.current = null;
      empiricalResumeAtOriginRef.current = false;
      lastDeltaRecalageRef.current = null;
      nextStopAnchorRowRef.current = -1;
      lastAnchoredRowRef.current = null;
      lastDepartedRowRef.current = null;
      lastDepartedSKmRef.current = null;
      lastArretSKmRef.current = null;
      forceRealignOnResumeRef.current = false;
      lastEmpiricalVertRef.current = null;
      // Le delta d'avant est conservé (autoScrollBaseRef n'est pas remis à zéro) : le premier
      // ancrage GPS le resynchronise vers useTrainDist au lieu de le recalculer.
      keepDeltaAfterResetRef.current =
        source !== "train-change" && autoScrollBaseRef.current != null;
      if (source === "train-change") {
        autoScrollBaseRef.current = null;
        setActiveRowIndex(0); // comme sur page fraîche ; le Play repose la 1ʳᵉ ligne utile
      }
      setSelectedRowIndex(null);
      window.dispatchEvent(
        new CustomEvent("lim:station-arret", { detail: { active: false, source: "soft-reset" } })
      );
      logTestEvent("ft:soft-reset", { source, keepDelta: keepDeltaAfterResetRef.current });
    };
    window.addEventListener("lim:soft-reset", handler);
    return () => window.removeEventListener("lim:soft-reset", handler);
  }, []);

  useEffect(() => { effectiveFtViewRef.current = effectiveFtView; }, [effectiveFtView]);

    // ✅ Replay / Simulation : sélection et recalage "déterministes" sans clic DOM
  // Le player peut injecter : window.dispatchEvent(new CustomEvent("ft:standby:set", { detail: { rowIndex } }))
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<any>;
      const d = ce?.detail ?? {};

      const raw = d.rowIndex;
      const rowIndex =
        typeof raw === "number" ? raw : parseInt(String(raw ?? ""), 10);

      if (!Number.isFinite(rowIndex)) return;

      // Sélection visuelle + base de recalage (comme un clic sur la ligne)
      setSelectedRowIndex(rowIndex);
      recalibrateFromRowRef.current = rowIndex;
    };

    window.addEventListener("ft:standby:set", handler as EventListener);
    return () => {
      window.removeEventListener("ft:standby:set", handler as EventListener);
    };
  }, []);


  // quand le mode auto-scroll (play) s'allume/s'éteint
  useEffect(() => {
    if (!autoScrollEnabled) {
      // on NE TOUCHE PLUS au delta horaire :
      // - on garde la dernière valeur affichée dans la TitleBar
      // - la base interne est simplement réinitialisée
      autoScrollBaseRef.current = null;

      // On désactive tout éventuel scroll manuel en cours
      isManualScrollRef.current = false;
      if (manualScrollTimeoutRef.current !== null) {
        window.clearTimeout(manualScrollTimeoutRef.current);
        manualScrollTimeoutRef.current = null;
      }
      return;
    }

    // helpers
    const toMinutes = (s: string) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(s);
      if (!m) return NaN;
      return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    };
    const minutesToHHMM = (mins: number) => {
      // on replie sur 24h si besoin
      const total = ((mins % (24 * 60)) + (24 * 60)) % (24 * 60);
      const hh = Math.floor(total / 60)
        .toString()
        .padStart(2, "0");
      const mm = (total % 60).toString().padStart(2, "0");
      return `${hh}:${mm}`;
    };

    // ➜ nouvel helper : delta arrondi à la minute la plus proche
const computeFixedDelay = (now: Date, ftMinutes: number) => {
  const nowTotalSec =
    now.getHours() * 3600 +
    now.getMinutes() * 60 +
    now.getSeconds()

  const ftTotalSec = ftMinutes * 60

  const deltaSec = nowTotalSec - ftTotalSec

  // arrondi à la minute entière la plus proche (affichage actuel)
  const fixedDelayMin = Math.round(deltaSec / 60)

  return { fixedDelayMin, deltaSec }
}


    // Base "classique" : à partir de la première heure FT dispo
    // ✅ Robuste : on lit la première heure réellement affichée dans le DOM (priorité réel, sinon théorique)
    const captureBaseFromFirstRow = () => {
      const replayIso = (() => { try { return (window as any).__limgptDemo?.nowIso?.() ?? (window as any).__limgptReplay?.nowIso?.() ?? null; } catch { return null; } })();
      const now = replayIso ? new Date(replayIso) : new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const nowMinFloat = nowMin + now.getSeconds() / 60;

      const container = scrollContainerRef.current;
      if (!container) return null;

      const rows = Array.from(
        container.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main")
      );

      const parseMinutesFromRow = (tr: HTMLTableRowElement): number | null => {
        // ⚠️ CORRIGÉ le 13/08 — on lit la DONNÉE, plus le DOM.
        //
        // Même défaut que dans `captureBaseFromRowIndex` : cette fonction
        // interrogeait `td:nth-child(6) .ft-hora-depart` / `.ft-hora-theo`, or
        // la 6e colonne est devenue « Pass » et `.ft-hora-theo` n'existe plus.
        // C'est la base capturée dans le cas COURANT — quand aucune ligne de
        // standby n'a été choisie — donc son échec fige la progression en marche
        // normale, pas seulement en sortie de standby.
        //
        // 🪤 Reconnaissance NON ancrée : l'origine affiche « 13:06+ »
        // (= 13:06:30, cf. parseHoraToMinutes — sémantique 2026 du « + »).
        const rowAttr = tr.getAttribute("data-ft-row");
        const rowIdx = rowAttr ? parseInt(rowAttr, 10) : NaN;
        const txt = Number.isFinite(rowIdx)
          ? resolveHoraForRowIndex(rowIdx).trim()
          : "";

        // Accepte HH:MM et HH:MM:SS, avec ou sans suffixe.
        const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(txt);
        if (!m) return null;

        const hh = Number(m[1]);
        const mm = Number(m[2]);
        const ss = m[3] != null ? Number(m[3]) : 0;

        if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(ss)) return null;

        // « + » après l'heure = +30 s (format 2026).
        return hh * 60 + mm + ss / 60 + (/\+/.test(txt) ? 0.5 : 0);
      };

      let firstHoraMin: number | null = null;
      for (const tr of rows) {
        const m = parseMinutesFromRow(tr);
        if (m == null) continue;
        firstHoraMin = m;
        break;
      }

      if (firstHoraMin == null) return null;

      const { fixedDelayMin: fixedDelay, deltaSec } = computeFixedDelay(now, firstHoraMin);
      return { realMinInt: nowMin, realMinFloat: nowMinFloat, firstHoraMin, fixedDelay, deltaSec };
    };


  // Base "mode Standby" : à partir de la ligne sélectionnée
  const captureBaseFromRowIndex = (rowIndex: number) => {
    const replayIso = (() => { try { return (window as any).__limgptDemo?.nowIso?.() ?? (window as any).__limgptReplay?.nowIso?.() ?? null; } catch { return null; } })();
    const now = recalibrateAtTimeRef.current ?? (replayIso ? new Date(replayIso) : new Date());
    recalibrateAtTimeRef.current = null;
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const nowMinFloat = nowMin + now.getSeconds() / 60;

    // En reprise de standby ACTIF, on force la base sur la ligne verrouillée.
    // Sinon (recalage GPS, départ ARRET), on utilise le rowIndex fourni par l'appelant.
    const inActiveStandby = selectedRowIndex != null;
    const lockedRowIndex =
      inActiveStandby && standbyLockedRowRef.current != null && Number.isFinite(standbyLockedRowRef.current)
        ? standbyLockedRowRef.current
        : rowIndex;

    // 1) Priorité : lire l'heure directement dans le DOM de la ligne verrouillée
    let rowMin: number | null = null;
    let rowHoraText: string | null = null;
    let rowHoraSource:
      | "DONNEE"
      | "DOM_DEPART"
      | "DOM_THEO"
      | "THEO_FALLBACK"
      | "NONE" = "NONE";

    // ⚠️ CORRIGÉ le 13/08 — on lit la DONNÉE, plus le DOM.
    //
    // Cette étape interrogeait `td:nth-child(6) .ft-hora-depart` et
    // `.ft-hora-theo`. Or depuis la mise en page 2026 : la 6e colonne est
    // devenue « Pass », le span `.ft-hora-depart` se trouve en colonne 7, et
    // `.ft-hora-theo` n'existe plus du tout (vérifié dans le DOM : 0 occurrence).
    // La voie principale ne pouvait donc plus rien produire, et la BASE du mode
    // horaire n'était plus constituée — d'où l'absence de delta à la sortie de
    // standby ET l'absence de progression de la position, constatées en ligne
    // le 13/08 puis reproduites en local.
    //
    // 🪤 Le format n'est pas toujours strictement « HH:MM » : l'origine affiche
    // « 13:06+ ». La reconnaissance ne doit donc PAS être ancrée aux extrémités.
    const txtLigne = resolveHoraForRowIndex(lockedRowIndex).trim();
    const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(txtLigne);
    if (m) {
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      const ss = m[3] != null ? Number(m[3]) : 0;

      if (Number.isFinite(hh) && Number.isFinite(mm) && Number.isFinite(ss)) {
        // « + » après l'heure = +30 s (format 2026, cf. parseHoraToMinutes).
        const demi = /\+/.test(txtLigne) ? 0.5 : 0;
        rowMin = hh * 60 + mm + ss / 60 + demi;
        rowHoraText = txtLigne;
        rowHoraSource = "DONNEE";
      }
    }

    // 2) Fallback : horaire théorique interne sur la ligne verrouillée
    if (rowMin == null) {
      const v = horaTheoMinutesByIndex[lockedRowIndex];
      if (typeof v === "number" && Number.isFinite(v)) {
        rowMin = v;
        rowHoraText = formatMinutesToHora(Math.round(v));
        rowHoraSource = "THEO_FALLBACK";
      }
    }

    const lockedEntry = rawEntries[lockedRowIndex] as any;
    const inputEntry = rawEntries[rowIndex] as any;

    logTestEvent("ft:delta:capture-base-from-row", {
      inputRowIndex: rowIndex,
      lockedRowIndex,
      standbyLockedRowCurrent: standbyLockedRowRef.current,
      selectedRowIndexCurrent: selectedRowIndex,
      activeRowIndexCurrent: activeRowIndex,
      recalibrateFromRowCurrent: recalibrateFromRowRef.current,

      inputPk: inputEntry?.pk ?? null,
      inputPkAdif: inputEntry?.pk_adif ?? null,
      inputPkLfp: inputEntry?.pk_lfp ?? null,
      inputPkRfn: inputEntry?.pk_rfn ?? null,
      inputNetwork: inputEntry?.network ?? null,
      inputDependencia: inputEntry?.dependencia ?? null,

      lockedPk: lockedEntry?.pk ?? null,
      lockedPkAdif: lockedEntry?.pk_adif ?? null,
      lockedPkLfp: lockedEntry?.pk_lfp ?? null,
      lockedPkRfn: lockedEntry?.pk_rfn ?? null,
      lockedNetwork: lockedEntry?.network ?? null,
      lockedDependencia: lockedEntry?.dependencia ?? null,

      horaSource: rowHoraSource,
      horaText: rowHoraText,
      rowMin,
    });

    if (rowMin == null) return null;

    const { fixedDelayMin: fixedDelay, deltaSec } = computeFixedDelay(now, rowMin);

    return {
      realMinInt: nowMin,
      realMinFloat: nowMinFloat,
      firstHoraMin: rowMin,
      fixedDelay,
      deltaSec,
    };
  };

    // Sync base horaire vers useTrainDist (FTHorizontal) pour que les 2 modes partagent le même delta
    const syncBaseToHorizontal = (base: typeof autoScrollBaseRef.current) => {
      if (!base) return;
      window.dispatchEvent(new CustomEvent("ft:delta:base-sync", {
        detail: { firstHoraMin: base.firstHoraMin, realMinFloat: base.realMinFloat },
      }));
    };

    // 11/11 — Un recalage de DÉPART GPS en attente (recalibrateAtTimeRef posé par
    // gps:arret:departure-confirmed) ne doit JAMAIS être avalé par l'état « premier Play » :
    // 9712 du 11/11, Play train arrêté à Figueres → filet → stand-by initial → départ GPS à
    // 13:33:36 → ce bloc consommait le drapeau sans exécuter le recalage ; l'heure 13:33:21
    // est restée en attente et a servi de base au départ de Girona à 13:53 (− 20 min).
    if (skipInitialStandbyRecalibrationRef.current && recalibrateAtTimeRef.current != null) {
      skipInitialStandbyRecalibrationRef.current = false;
    }

    // Bug 1 fix : au premier Play (stand-by initial), on ne calcule aucun delta.
    // Le delta sera calculé quand l'utilisateur tapera sur la ligne pour valider le départ.
    if (skipInitialStandbyRecalibrationRef.current) {
      skipInitialStandbyRecalibrationRef.current = false;
      // autoScrollBaseRef.current reste null : FT figée visuellement, aucun delta affiché
    } else {
      // ✅ Choix de la base : soit ligne sélectionnée (Standby), soit première ligne
      const forcedIndex = recalibrateFromRowRef.current;
      if (forcedIndex != null) {
        autoScrollBaseRef.current = captureBaseFromRowIndex(forcedIndex);

        if (autoScrollBaseRef.current) {
          lastDeltaRecalageRef.current = {
            rowIndex: forcedIndex,
            source: "MANUAL",
            ts: Date.now(),
          };

          logTestEvent("ft:delta:recalage:mark", {
            rowIndex: forcedIndex,
            source: "MANUAL",
          });
        }

        recalibrateFromRowRef.current = null;
      } else if (
        stationArretRef.current !== null &&
        stationArretRef.current.kind === "station" &&
        stationArretRef.current.frozenRowIndex === 0
      ) {
        // 11/10 — Play « prêt au départ » à l'ORIGINE alors qu'un arrêt GPS est déjà armé sur
        // la gare de départ (9710 du 11/10 : Play à 12:04:55, départ réel 12:06:29) : on
        // calculait ici un delta « − 1 min » sur l'heure du clic, qui n'a aucun sens tant que
        // le train n'est pas parti. Pas de base : le delta naît au départ confirmé
        // (chemin gps:arret:departure-confirmed → recalibrateAtTimeRef), comme en stand-by.
        autoScrollBaseRef.current = null;
        logTestEvent("ft:delta:play-skip-arret-origine", {
          frozenRowIndex: stationArretRef.current.frozenRowIndex,
          frozenSKm: stationArretRef.current.frozenSKm,
        });
      } else {
        autoScrollBaseRef.current = captureBaseFromFirstRow();
      }
      syncBaseToHorizontal(autoScrollBaseRef.current);
    }

    // On mémorise la position de scroll actuelle comme "base"
    if (scrollContainerRef.current) {
      lastAutoScrollTopRef.current = scrollContainerRef.current.scrollTop;
    }

    if (autoScrollBaseRef.current) {
      const fixed = autoScrollBaseRef.current.fixedDelay;
      const deltaSec = autoScrollBaseRef.current.deltaSec;
      const text =
        fixed === 0 ? "0 min" : fixed > 0 ? `+ ${fixed} min` : `- ${-fixed} min`;

      if (effectiveFtView === "ES") {
        window.dispatchEvent(
          new CustomEvent("lim:schedule-delta", {
            detail: {
              text,
              isLargeDelay: Math.abs(fixed) >= 5,
              deltaSec,
            },
          })
        );
      }
    } // ✅ fermeture du if (autoScrollBaseRef.current) manquante

    const updateFromClock = (forcedHHMM?: string) => {
      // si heure forcée (console), on garde l'ancien comportement
      if (forcedHHMM && /^\d{1,2}:\d{2}$/.test(forcedHHMM)) {
        const mainRows = document.querySelectorAll<HTMLTableRowElement>(
          "table.ft-table tbody tr.ft-row-main"
        );
        if (!mainRows.length) return;

        const targetMin = toMinutes(forcedHHMM);
        if (Number.isNaN(targetMin)) return;

        let exactDataIndex: number | null = null;
        let lastPastDataIndex: number | null = null;
        let firstValidDataIndex: number | null = null;

        for (let i = 0; i < mainRows.length; i++) {
          const tr = mainRows[i];
          const dataIndexAttr = tr.getAttribute("data-ft-row");
          const dataIndex = dataIndexAttr ? parseInt(dataIndexAttr, 10) : NaN;
          if (!Number.isFinite(dataIndex)) continue;

          const rowMin = horaTheoMinutesByIndex[dataIndex];
          if (typeof rowMin !== "number" || !Number.isFinite(rowMin)) continue;

          if (firstValidDataIndex == null) firstValidDataIndex = dataIndex;

          if (rowMin === targetMin && exactDataIndex == null) {
            exactDataIndex = dataIndex;
          }
          if (rowMin <= targetMin) {
            lastPastDataIndex = dataIndex;
          }
        }

        const picked =
          exactDataIndex ?? lastPastDataIndex ?? firstValidDataIndex ?? 0;

        setActiveRowIndex(picked);
        return;

      }

      const base = autoScrollBaseRef.current;
      if (!base) return;

      // heure courante : heure replay si disponible, sinon heure réelle
      const replayNowIso = (() => {
        try { return (window as any).__limgptDemo?.nowIso?.() ?? (window as any).__limgptReplay?.nowIso?.() ?? null; } catch { return null; }
      })();
      const now = replayNowIso ? new Date(replayNowIso) : new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();

      const baseRealMinInt =
        typeof base.realMinInt === "number" && Number.isFinite(base.realMinInt)
          ? base.realMinInt
          : null;

      const baseFirstHoraMin =
        typeof base.firstHoraMin === "number" && Number.isFinite(base.firstHoraMin)
          ? base.firstHoraMin
          : null;

      const elapsed =
        baseRealMinInt != null ? nowMin - baseRealMinInt : null;

      const effectiveMin =
        baseFirstHoraMin != null && elapsed != null
          ? baseFirstHoraMin + elapsed
          : null;

      const effectiveHHMM =
        effectiveMin != null && Number.isFinite(effectiveMin)
          ? minutesToHHMM(effectiveMin)
          : "INVALID";

      // on met dans la console exactement ce que tu veux regarder
      console.log(
        `[FT][auto] heure réelle = ${minutesToHHMM(
          nowMin
        )} | première heure FT = ${
          baseFirstHoraMin != null ? minutesToHHMM(baseFirstHoraMin) : "INVALID"
        } | diff (minutes depuis activation) = ${
          elapsed ?? "INVALID"
        } | heure EFFECTIVE utilisée pour le '>' = ${effectiveHHMM}`
      );

      // ✅ Garde-fou : si la base horaire est invalide, on ne touche ni à la ligne active
      // ni au scroll. On conserve simplement la dernière ligne valide.
      if (
        baseRealMinInt == null ||
        baseFirstHoraMin == null ||
        elapsed == null ||
        effectiveMin == null ||
        !Number.isFinite(effectiveMin)
      ) {
        return;
      }

      // 🔁 PAUSE AUTOMATIQUE SUR HEURE D’ARRIVÉE
      // Garde : si un ARRÊT GPS est déjà actif, on ne double-déclenche pas
      // via le fallback horaire (la détection GPS gère déjà l’arrêt + le départ).
      if (referenceModeRef.current === "HORAIRE" && stationArretRef.current === null) {
        const arrivalList = arrivalEventsRef.current || [];
        if (Array.isArray(arrivalList) && arrivalList.length > 0) {
          const matchingArrival = arrivalList.find(
            (ev) => ev.arrivalMin === effectiveMin
          );

          if (matchingArrival) {
            // Garde-fou PK : si le dernier PK GPS connu est a plus de 10 km du PK de la gare,
            // ne pas declencher le standby (delta faux ou position incoherente).
            // 11/10 — comparaison en U (pkInternal) des DEUX cotes : le PK GPS est le PK brut du
            // reseau (RFN 467,5 a Perpignan) alors que `entry.pk` de la fiche est deja l'U (805,5).
            // Le 9705 du 11/10 a vu son stand-by d'arrivee a Perpignan rejete pour « 338 km ».
            const frozenPkRaw = lastGpsPositionRef.current?.pk
            const frozenPk =
              frozenPkRaw != null && Number.isFinite(frozenPkRaw)
                ? pkToU(frozenPkRaw, guessNetFromPk(frozenPkRaw))
                : null
            const stationPkRaw = rawEntries[matchingArrival.rowIndex]?.pk
            const stationPkU = getRowU(rawEntries[matchingArrival.rowIndex])
            const stationPk = stationPkU ?? (stationPkRaw != null ? Number(stationPkRaw) : NaN)
            const HORAIRE_STANDBY_MAX_PK_DIST_KM = 10

            if (
              frozenPk != null &&
              Number.isFinite(frozenPk) &&
              Number.isFinite(stationPk) &&
              Math.abs(frozenPk - stationPk) > HORAIRE_STANDBY_MAX_PK_DIST_KM
            ) {
              logTestEvent("ft:auto:arrival-stop:rejected-pk-too-far", {
                rowIndex: matchingArrival.rowIndex,
                frozenPk,
                frozenPkRaw,
                stationPk,
                distKm: Math.abs(frozenPk - stationPk),
                threshold: HORAIRE_STANDBY_MAX_PK_DIST_KM,
              });
              // Trop loin de la gare : pas de standby automatique
            } else {

            logTestEvent("ft:auto:arrival-stop", {
              rowIndex: matchingArrival.rowIndex,
              arrivalMin: matchingArrival.arrivalMin,
              effectiveHHMM,
            });

            // On place la ligne active et la sélection sur cette arrivée
            setActiveRowIndex(matchingArrival.rowIndex);

            setSelectedRowIndex(matchingArrival.rowIndex);
            recalibrateFromRowRef.current = matchingArrival.rowIndex;
            standbyLockedRowRef.current = matchingArrival.rowIndex;

            // 👉 NOUVEAU : on recale immédiatement la FT sur cette ligne
            const container = scrollContainerRef.current;
            if (container) {
              const activeRow = document.querySelector<HTMLTableRowElement>(
                `tr.ft-row-main[data-ft-row="${matchingArrival.rowIndex}"]`
              );
              const refLine = document.querySelector<HTMLDivElement>(".ft-active-line");

              if (activeRow && refLine) {
                const rowRect = activeRow.getBoundingClientRect();
                const refRect = refLine.getBoundingClientRect();

                const rowCenterY = rowRect.top + rowRect.height / 2;
                const refCenterY = refRect.top + refRect.height / 2;
                const delta = rowCenterY - refCenterY;

                if (delta !== 0) {
                  const currentScrollTop = container.scrollTop;
                  let targetScrollTop = currentScrollTop + delta;

                  const maxScrollTop = container.scrollHeight - container.clientHeight;
                  if (maxScrollTop >= 0) {
                    if (targetScrollTop < 0) targetScrollTop = 0;
                    if (targetScrollTop > maxScrollTop) targetScrollTop = maxScrollTop;

                    isProgrammaticScrollRef.current = true;
                    container.scrollTo({
                      top: targetScrollTop,
                      behavior: "auto",
                    });
                    lastAutoScrollTopRef.current = targetScrollTop;
                  }
                }
              }
            }

// On passe en vrai Standby automatique :
// l’autoscroll reste engagé mais entre dans
// la même logique interne qu’un standby manuel.
window.dispatchEvent(
  new CustomEvent("ft:auto-scroll-change", {
    detail: { enabled: true, standby: true, origine: "auto", pk: Number(stationPkRaw) || undefined },
  })
);
// Afficher le badge ARRÊT (même comportement visuel que le GPS ARRET)
window.dispatchEvent(
  new CustomEvent("lim:station-arret", {
    detail: { active: true, source: "horaire" },
  })
);
            // On s’arrête là pour cette minute : plus de recalage auto
            return;
            } // fin else (garde-fou PK OK)
          }
        }
      }

      // on cherche la ligne FT la plus proche de cette heure effective
          const mainRows = document.querySelectorAll<HTMLTableRowElement>(
        "table.ft-table tbody tr.ft-row-main"
      );
      if (!mainRows.length) return;

      let exactDataIndex: number | null = null;
      let lastPastDataIndex: number | null = null;
      let firstValidDataIndex: number | null = null;

      for (let i = 0; i < mainRows.length; i++) {
        const tr = mainRows[i];
        const dataIndexAttr = tr.getAttribute("data-ft-row");
        const dataIndex = dataIndexAttr ? parseInt(dataIndexAttr, 10) : NaN;
        if (!Number.isFinite(dataIndex)) continue;

        const rowMin = horaTheoMinutesByIndex[dataIndex];
        if (typeof rowMin !== "number" || !Number.isFinite(rowMin)) continue;

        if (firstValidDataIndex == null) firstValidDataIndex = dataIndex;

        if (rowMin === effectiveMin && exactDataIndex == null) {
          exactDataIndex = dataIndex;
        }
        if (rowMin <= effectiveMin) {
          lastPastDataIndex = dataIndex;
        }
      }

      let dataIndex =
        exactDataIndex ?? lastPastDataIndex ?? firstValidDataIndex ?? activeRowIndex;

      // ✅ Tick 0 : on évite le "saut" au démarrage
      // - en reprise après Standby, on reste immédiatement sur la vraie ligne de recalage
      // - sinon, on garde le comportement historique (1ère ligne valide)
      if (referenceModeRef.current === "HORAIRE" && elapsed === 0) {
        const recalIndex =
          typeof forcedIndex === "number" && Number.isFinite(forcedIndex)
            ? forcedIndex
            : null;

        const standbyIndex =
          selectedRowIndex != null && Number.isFinite(selectedRowIndex)
            ? selectedRowIndex
            : null;

        const immediateIndex = recalIndex ?? standbyIndex;

        if (immediateIndex != null) {
          dataIndex = immediateIndex;
        } else if (firstValidDataIndex != null) {
          dataIndex = firstValidDataIndex;
        }
      }

      // 👉 Le moteur horaire ne pilote la ligne active que si on est en mode HORAIRE
      if (referenceModeRef.current === "HORAIRE") {

        // ✅ Tick 0 : on évite le "saut" visuel dû au recalage scroll auto
        // (on bloque le scroll programmatique très brièvement)
        if (elapsed === 0) {
          isManualScrollRef.current = true;
          window.setTimeout(() => {
            isManualScrollRef.current = false;
          }, 600);
        }

        setActiveRowIndex(dataIndex);
      }

      // pour la TitleBar : on renvoie le décalage figé au moment du play
      const fixed = base.fixedDelay ?? 0;
      const text =
        fixed === 0 ? "0 min" : fixed > 0 ? `+ ${fixed} min` : `- ${-fixed} min`;
      if (effectiveFtView === "ES") {
        window.dispatchEvent(
          new CustomEvent("lim:schedule-delta", {
            detail: {
              text,
              isLargeDelay: Math.abs(fixed) >= 5,
            },
          })
        );
      }

    }; // ✅ fermeture de updateFromClock (manquante dans TON fichier)

    // premier calage immédiat
    updateFromClock();

    // recalcule chaque minute (heure réelle)
    const timer = setInterval(() => {
      updateFromClock();
    }, 60_000);

    const handleForceTime = (e: Event) => {
      const ce = e as CustomEvent;
      const time = ce?.detail?.time as string | undefined;
      if (time) {
        console.log("[FT] heure forcée =", time);
        updateFromClock(time);
      }
    };
    window.addEventListener("ft:force-time", handleForceTime);

    return () => {
      clearInterval(timer);
      window.removeEventListener("ft:force-time", handleForceTime);
    };
  }, [autoScrollEnabled, recalibrateTrigger]);

  // avance auto de la ligne active tant qu'on est en play :
  // on ajuste le scroll pour rapprocher la ligne active de la ligne rouge
  // (on autorise désormais le scroll à monter OU descendre),
  // quel que soit le mode de référence (HORAIRE ou GPS).
useEffect(() => {
    // #26 : en scroll épinglé, c'est la boucle rAF qui pilote le scroll.
    // On neutralise l'ancien recentrage ligne-par-ligne pour éviter le conflit.
    if (FT_PINNED_SCROLL) return;
    // ✅ GPS passif : sans autoscroll engagé, l'indicateur GPS peut évoluer,
    // mais la FT ne doit pas se recentrer toute seule.
    if (!autoScrollEnabled) return;
    if (activeRowIndex == null) return;

    const container = scrollContainerRef.current;
    if (!container) return;

    const activeRow = document.querySelector<HTMLTableRowElement>(
      `tr.ft-row-main[data-ft-row="${activeRowIndex}"]`
    );
    const refLine = document.querySelector<HTMLDivElement>(".ft-active-line");

    if (!activeRow || !refLine) return;

    const rowRect = activeRow.getBoundingClientRect();
    const refRect = refLine.getBoundingClientRect();

    // Centre vertical de la ligne active (en coordonnées écran)
    const rowCenterY = rowRect.top + rowRect.height / 2;
    // Position verticale de la ligne rouge (milieu)
    const refCenterY = refRect.top + refRect.height / 2;

    // delta > 0 : la ligne est sous la ligne rouge → on monte le tableau
    // delta < 0 : la ligne est au-dessus de la ligne rouge → on descend le tableau
    const delta = rowCenterY - refCenterY;

    // Si la ligne est déjà parfaitement alignée, on ne fait rien
    if (delta === 0) return;

    // Si l'utilisateur est en train de scroller manuellement, on ne touche pas au scroll
    // sauf juste après une reprise de standby, où on autorise un seul réalignement immédiat
    const bypassManualLock = forceRealignOnResumeRef.current;

    if (isManualScrollRef.current && !bypassManualLock) {
      return;
    }

    if (bypassManualLock) {
      forceRealignOnResumeRef.current = false;
    }

    const currentScrollTop = container.scrollTop;
    let targetScrollTop = currentScrollTop + delta;

    // On borne proprement dans [0 ; maxScrollTop]
    const maxScrollTop = container.scrollHeight - container.clientHeight;
    if (maxScrollTop < 0) return;

    if (targetScrollTop < 0) targetScrollTop = 0;
    if (targetScrollTop > maxScrollTop) targetScrollTop = maxScrollTop;
        console.log("[FT auto-scroll debug]", {
      referenceMode,
      activeRowIndex,
      rowCenterY,
      refCenterY,
      delta,
      currentScrollTop,
      targetScrollTop,
      maxScrollTop,
      blockedByClampTop: delta < 0 && currentScrollTop === 0 && targetScrollTop === 0,
      blockedByClampBottom:
        delta > 0 &&
        currentScrollTop === maxScrollTop &&
        targetScrollTop === maxScrollTop,
      isManualScroll: isManualScrollRef.current,
    });

    // Si après bornage la valeur n'a pas changé, inutile de scroller
    if (targetScrollTop === currentScrollTop) return;

    isProgrammaticScrollRef.current = true;
    container.scrollTo({
      top: targetScrollTop,
      behavior: "auto",
    });
    lastAutoScrollTopRef.current = targetScrollTop;
  }, [autoScrollEnabled, activeRowIndex, referenceMode, forceRealignTrigger]);

  //
  // ===== 2. LOGIQUE MÉTIER DE SENS ===================================
  //

  /**
   * ⚠️ NOM HISTORIQUE TROMPEUR — corrigé le 12/08 (urgence 9713).
   *
   * Ce drapeau ne désigne PLUS la parité du numéro de train mais le SENS DE
   * CIRCULATION réel, tel que déclaré dans le normalisé :
   *   true  = sudNord (Can Tunis → Perpignan, PK croissants)
   *   false = nordSud (Perpignan → Can Tunis, PK décroissants)
   *
   * La parité ne prédit PAS le sens : 9711, 9713, 9715 sont impairs mais
   * circulent en nordSud, et 38510 est pair et circule aussi en nordSud.
   * Le 9713 (Perpignan → Barcelone) s'affichait donc à l'envers.
   *
   * Repli sur la parité si le sens n'est pas déclaré (train inconnu du
   * normalisé) : l'ancien comportement, plutôt que rien.
   */
  const isOdd = useMemo(
    () => (trainNumber === null ? null : isTrainSudNord(trainNumber)),
    [trainNumber]
  );
  const currentCsvSens: CsvSens | null = useMemo(() => {
    if (isOdd === null) return null;
    return isOdd ? "IMPAIR" : "PAIR";
  }, [isOdd]);

    // ===== Expose le contexte train à la TitleBar (sens + disponibilité FT France) =====
  useEffect(() => {
    if (trainNumber === null || isOdd === null || currentCsvSens === null) return;

    // ⚠️ Ici, on suit la convention ACTUELLE de ton FT.tsx :
    // isOdd === true  -> "IMPAIR (Espagne→France)" (cf tes logs)
    // isOdd === false -> "PAIR  (France→Espagne)"
    const direction: "FR_ES" | "ES_FR" = isOdd ? "ES_FR" : "FR_ES";

    const hasFranceFt = FT_FR_WHITELIST.has(trainNumber);

    window.dispatchEvent(
      new CustomEvent("ft:train-context-change", {
        detail: { trainNumber, direction, hasFranceFt, csvSens: currentCsvSens },
      })
    );
  }, [trainNumber, isOdd, currentCsvSens, FT_FR_WHITELIST]);

  //
  // ===== 3. SÉLECTION + ORIENTATION + TRONQUAGE DU PARCOURS ===========
  //
  // 27/10 — Position du train pour le menu Paramètres → Tunnels (lib/trainPosition).
  // Lue à la demande : on retrouve le pk_internal sous la flèche (trainContentYRef,
  // repère contenu) en interpolant entre les lignes, comme le placement GPS le fait
  // dans l'autre sens. Position non déterminée tant que le défilement auto est coupé.
  const rawEntriesForPkRef = React.useRef<any[]>([]);
  useEffect(() => registerTrainPkProvider({
    isVisible: () => scrollContainerRef.current?.offsetParent != null,
    getPkInternal: () => {
      const container = scrollContainerRef.current;
      const yTrain = trainContentYRef.current;
      if (!autoScrollEnabledRef.current || !container || yTrain == null) return null;
      const pts: { u: number; y: number }[] = [];
      for (const tr of Array.from(container.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main"))) {
        const idx = Number(tr.getAttribute("data-ft-row"));
        if (!Number.isFinite(idx)) continue;
        const u = getRowU(rawEntriesForPkRef.current[idx]);
        if (u == null) continue;
        pts.push({ u, y: tr.offsetTop + tr.offsetHeight / 2 - 2 });
      }
      if (pts.length < 2) return null;
      pts.sort((a, b) => a.y - b.y);
      if (yTrain <= pts[0].y) return pts[0].u;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if (yTrain >= a.y && yTrain <= b.y) {
          return b.y === a.y ? a.u : a.u + ((yTrain - a.y) / (b.y - a.y)) * (b.u - a.u);
        }
      }
      return pts[pts.length - 1].u;
    },
  }), []);

  const rawEntries = useMemo(() => {
    if (isOdd === null) {
      console.log("[FT] Pas encore de trainNumber -> aucune ligne affichée");
      return [];
    }

    let picked: FTEntry[];
    let oriented: FTEntry[];

    // ⚠️ AUCUNE INVERSION (corrigé le 12/08) : les DEUX tables du normalisé sont
    // déjà stockées dans l'ORDRE DE PARCOURS —
    //   sudNord : 615.9 CAN TUNIS-AV → 805.5 PERPIGNAN BV
    //   nordSud : 805.5 PERPIGNAN BV → 615.9 CAN TUNIS-AV
    // L'ancien `.reverse()` du cas nordSud remettait la fiche en PK croissants,
    // donc à CONTRE-SENS de la marche (Barcelone en tête pour un train qui va
    // vers Barcelone). La fiche se lit désormais toujours dans le sens du train.
    if (isOdd) {
      picked = getFtLignePair(trainNumber);
      oriented = picked;
      console.log(
        "[FT] Sens choisi: sudNord (Can Tunis→Perpignan, PK croissants) / Jeu de données = getFtLignePair(trainNumber)"
      );
    } else {
      picked = getFtLigneImpair(trainNumber);
      oriented = picked;
      console.log(
        "[FT] Sens choisi: nordSud (Perpignan→Can Tunis, PK décroissants) / Jeu de données = getFtLigneImpair(trainNumber)"
      );
    }

    function normName(s: string) {
      return s
        .toLowerCase()
        .replace(/\u00a0/g, " ")
        .replace(/[-–]/g, " ")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }

    function fuzzyMatch(aNorm: string, bNorm: string) {
      if (!aNorm || !bNorm) return false;
      return (
        aNorm === bNorm ||
        aNorm.startsWith(bNorm) ||
        bNorm.startsWith(aNorm) ||
        aNorm.includes(bNorm) ||
        bNorm.includes(aNorm)
      );
    }

    const hasFranceFtLocal = !!trainNumber && FT_FR_WHITELIST.has(trainNumber);
    let firstIdx = 0;
    let lastIdx = oriented.length - 1;

    // Tronquage NORMAL routeStart/routeEnd : évite d'afficher des branches hors parcours (ex: CAN TUNIS)
    if (routeStart && routeEnd) {
      const nStartWanted = normName(routeStart);
      const nEndWanted = normName(routeEnd);

      const startCandidates: number[] = [];
      const endCandidates: number[] = [];

      for (let i = 0; i < oriented.length; i++) {
        const e = oriented[i];
        if (e.isNoteOnly) continue;

        const depRaw = e.dependencia || "";
        if (!depRaw.trim()) {
          continue;
        }

        const nDep = normName(depRaw);

        if (fuzzyMatch(nDep, nStartWanted)) {
          startCandidates.push(i);
        }
        if (fuzzyMatch(nDep, nEndWanted)) {
          endCandidates.push(i);
        }
      }

      if (startCandidates.length > 0 && endCandidates.length > 0) {
        const sIdx = Math.min(...startCandidates);
        const eIdx = Math.max(...endCandidates);

        firstIdx = Math.min(sIdx, eIdx);
        lastIdx = Math.max(sIdx, eIdx);
      } else {
        console.warn(
          "[FT] Impossible de caler exactement la portion demandée.",
          "routeStart=",
          routeStart,
          "routeEnd=",
          routeEnd,
          "=> fallback: affichage de la totalité"
        );
      }
    }

    // Extension "France" : si train whitelisté, on étend la portion pour inclure UNIQUEMENT les lignes RFN
    // (sans toucher au terminus Barcelone, donc sans réintroduire CAN TUNIS)
    if (hasFranceFtLocal) {
      let minRfn = Number.POSITIVE_INFINITY;
      let maxRfn = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < oriented.length; i++) {
        const e = oriented[i] as any;
        if (e.isNoteOnly) continue;
        if (e.network === "RFN") {
          if (i < minRfn) minRfn = i;
          if (i > maxRfn) maxRfn = i;
        }
      }

      if (Number.isFinite(minRfn) && Number.isFinite(maxRfn)) {
        firstIdx = Math.min(firstIdx, minRfn);
        lastIdx = Math.max(lastIdx, maxRfn);
      }
    }
    const visibleEntries = oriented.slice(firstIdx, lastIdx + 1);

    const snapshot = visibleEntries
      .filter((e) => !e.isNoteOnly)
      .slice(0, 5)
      .map((e) => ({
        pk: e.pk,
        dependencia: e.dependencia,
        vmax: e.vmax,
      }));

    const firstEntry = visibleEntries[0] || {};
    const lastEntry = visibleEntries[visibleEntries.length - 1] || {};

    console.log(
      "[FT] Portion affichée:",
      routeStart,
      "→",
      routeEnd,
      "| index",
      firstIdx,
      "→",
      lastIdx,
      "| lignes visibles:",
      visibleEntries.length
    );

    console.log("[FT] Début portion:", {
      dependencia: (firstEntry as any).dependencia,
      pk: (firstEntry as any).pk,
      vmax: (firstEntry as any).vmax,
      isNoteOnly: (firstEntry as any).isNoteOnly,
    });

    console.log("[FT] Fin portion:", {
      dependencia: (lastEntry as any).dependencia,
      pk: (lastEntry as any).pk,
      vmax: (lastEntry as any).vmax,
      isNoteOnly: (lastEntry as any).isNoteOnly,
    });

    // Vérification si la destination est "Barcelona Sants"
    if (routeEnd === "Barcelona Sants") {
      // Vérifier si la dernière ligne est bien 621.0
      const lastLineIs621_0 = (lastEntry as any).pk === "621.0";

      // Affichage dans la console pour le débogage
      console.log(`Dernière ligne détectée, 621.0 : ${lastLineIs621_0 ? "Oui" : "Non"}`);
    }

    console.log(
      "[FT] Aperçu (5 premières lignes après tronquage):",
      snapshot
    );

    return visibleEntries;
  }, [isOdd, trainNumber, routeStart, routeEnd]);
  rawEntriesForPkRef.current = rawEntries as any[];

  // #25 — Mise à l'échelle PROPORTIONNELLE par SEGMENT (mesure + espace ajouté).
  // Principe : on mesure la hauteur NATURELLE entre 2 lignes principales (PK)
  // consécutives — ligne principale + TOUTES ses lignes intermédiaires/notes —
  // puis on AJOUTE uniquement l'espace vide manquant pour atteindre
  // `étalement × distance_km`. On n'ajoute jamais d'espace négatif (« écarter,
  // jamais rapprocher ») → le plancher de chaque segment est sa hauteur réelle.
  // L'espace est posé dans une ligne dédiée `tr.ft-scale-gap` (hauteur pilotée
  // ici en impératif, donc non touchée par les re-rendus GPS).
  useEffect(() => {
    const apply = () => {
      // ⚠️ Il y a 2 tables .ft-table : l'en-tête fixe (thead) ET le corps.
      // Les lignes (dont ft-scale-gap) sont dans la table du CORPS.
      const table = document.querySelector(
        ".ft-body-scroll table.ft-table"
      ) as HTMLElement | null;
      if (!table) return;

      const gapRows = Array.from(
        table.querySelectorAll<HTMLTableRowElement>("tr.ft-scale-gap")
      );
      // 1) Reset : toutes les lignes d'espacement à 0 avant de mesurer.
      const gapTdByIdx = new Map<number, HTMLElement>();
      for (const tr of gapRows) {
        const idx = Number(tr.getAttribute("data-scale-gap"));
        const td = tr.querySelector<HTMLElement>("td");
        if (td) {
          td.style.height = "0px";
          gapTdByIdx.set(idx, td);
        }
      }

      // 2) Mesure des positions des lignes principales (PK ↔ pixels).
      const measure = () =>
        Array.from(
          table.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main")
        ).map((tr) => {
          const idx = Number(tr.getAttribute("data-ft-row"));
          return {
            idx,
            top: tr.offsetTop,
            // ⚠️ Ancre kilométrique d'une ligne = son CENTRE, pas son bord haut :
            // une ligne représente un POINT (son PK). Ancrer les bandes sur
            // `offsetTop` faisait démarrer le surlignage LTV de Figueres sur le
            // HAUT de la ligne « Limite ADIF-LFPSA » — visuellement côté LFP,
            // alors que la zone (752.309) est 91 m au sud de la limite (752.4).
            // Constaté par l'utilisateur le 14/08. `top` reste le bord haut
            // (l'algorithme d'espacement mesure des écarts entre bords, inchangé).
            centre: tr.offsetTop + tr.offsetHeight / 2,
            pk: ftEntryPkNum(rawEntries[idx]),
          };
        });

      // Mise à l'échelle OFF = layout naturel (gaps laissés à 0).
      // ⚠️ On ne sort PLUS de la fonction ici : les bandes de surlignage des
      // notes se calculent dans les deux cas (cf. plus bas).
      // ⚠️ 15/08 — Le pli ne conditionne PLUS rien ici (cf. `infosLtvFolded`).
      if (ftScale.enabled) {
      const info = measure();

      // 3) BASE = densité (px/km) du segment le plus CONTRAINT (le plus de
      //    contenu intermédiaire pour la plus courte distance). C'est le plancher
      //    de densité imposé par la fiche train elle-même. Si l'étalement effectif
      //    ≥ base, TOUS les segments atteignent `étalement×distance` → vraiment
      //    proportionnel (le contenu intermédiaire occupe une partie de l'espace).
      let base = 0;
      // ── POINT MORT ─────────────────────────────────────────────────────────
      // Densité du segment le MOINS contraint (le moins de contenu pour le plus
      // de kilomètres). `extra` valant `max(0, eff × dist − hauteurNaturelle)`,
      // un segment cesse d'être écarté dès que `eff ≤ hauteurNaturelle / dist` :
      // en dessous du MINIMUM de ces rapports, plus AUCUN segment ne bouge et la
      // fiche est identique au mode non mis à l'échelle. C'est la borne basse
      // utile du curseur — plus bas, il ne ferait plus rien.
      let densiteMin = Infinity;
      for (let k = 0; k < info.length - 1; k++) {
        const a = info[k];
        const b = info[k + 1];
        if (a.pk == null || b.pk == null) continue;
        const dist = Math.abs(b.pk - a.pk);
        if (dist <= 0) continue;
        const naturalGap = b.top - a.top;
        base = Math.max(base, naturalGap / dist);
        densiteMin = Math.min(densiteMin, naturalGap / dist);
      }
      if (base > 0) {
        // ── DENSITÉ DE RÉFÉRENCE (= le 1× du curseur) ───────────────────────
        //
        // Densité pour laquelle le PLUS GRAND intervalle de la fiche remplit
        // exactement un écran. Ce n'est pas une constante : elle se calcule sur
        // la fiche chargée et sur la hauteur visible, donc elle suit
        // l'orientation de l'iPad et le pli du bloc info sans réglage à tenir à
        // jour. Un seuil fixe à 20 km (le Perthus, 18,80 km) bridait inutilement
        // les trains qui ne contiennent aucun intervalle de cette taille.
        //
        // ⚠️ 15/08 — C'ÉTAIT UN PLAFOND JUSQU'ICI, ça ne l'est plus.
        // Il garantissait qu'aucun intervalle ne dépasse la hauteur d'écran,
        // parce qu'on traversait alors l'intervalle sans AUCUNE ligne affichée —
        // donc sans Bloc, sans Vmax, sans rampe (les écrans vides du 14/08). Il
        // écrasait du même coup la course utile du curseur d'espacement à
        // 0,2-0,3, ce qui avait conduit à retirer le curseur.
        // La refonte du scroll intelligent a supprimé la cause : les valeurs
        // sont portées par une couche en surimpression qui n'a besoin d'aucune
        // ligne d'accueil (cf. FT_LABEL_COLS en tête de fichier). Un intervalle
        // plus haut que l'écran se traverse désormais avec ses cinq valeurs sous
        // les yeux et les graduations kilométriques comme témoin de vie. La
        // valeur devient donc la RÉFÉRENCE du curseur, plus sa borne.
        //
        // ⚠️ Ce qui reste vrai et ne doit pas bouger : le réglage porte sur la
        // DENSITÉ GLOBALE, jamais sur un intervalle particulier. Les rapports
        // entre segments restent rigoureusement exacts, seul le zoom change.
        // Plafonner chaque intervalle séparément détruirait la proportionnalité,
        // qui est tout l'intérêt de la mise à l'échelle.
        let plusGrandIntervalle = 0;
        for (let k = 0; k < info.length - 1; k++) {
          const a = info[k];
          const b = info[k + 1];
          if (a.pk == null || b.pk == null) continue;
          plusGrandIntervalle = Math.max(
            plusGrandIntervalle,
            Math.abs(b.pk - a.pk)
          );
        }
        const MARGE = 1.05;
        const hauteurVisible = scrollContainerRef.current?.clientHeight ?? 0;
        const densiteReference =
          hauteurVisible > 0 && plusGrandIntervalle > 0
            ? hauteurVisible / (plusGrandIntervalle * MARGE)
            : Infinity;

        // Curseur d'espacement (rétabli le 15/08). 1× = le plus grand intervalle
        // remplit un écran, soit exactement le comportement du 14/08 au 15/08.
        // En dessous : plus compact, plus de lignes à l'écran. Au-dessus : les
        // longs intervalles dépassent l'écran, ce qui est maintenant sans
        // conséquence sur la lisibilité des cinq colonnes.
        const multiplicateur =
          Number.isFinite(ftScale.multiplier) && ftScale.multiplier > 0
            ? ftScale.multiplier
            : 1;
        let effEtalement = Number.isFinite(densiteReference)
          ? densiteReference * multiplicateur
          : base * multiplicateur;

        // ── SEUIL DE PROPORTIONNALITÉ EXACTE ────────────────────────────────
        // `base` est la densité du segment le PLUS CONTRAINT (le plus de contenu
        // pour le moins de kilomètres). En dessous, ce segment reste bloqué à sa
        // hauteur naturelle — on écarte, on ne comprime jamais — et la fiche
        // ment sur les distances. À partir de `base`, TOUS les segments
        // atteignent `étalement × distance` : les rapports deviennent
        // rigoureusement exacts, et le RESTENT au-delà (on ne fait que zoomer).
        // C'est donc un PLANCHER d'exactitude, jamais un plafond.
        //
        // Publié vers TitleBar pour que le curseur sache où il se trouve. Le
        // seuil n'a rien d'une constante : il dépend de la fiche (contenu des
        // segments) et de la hauteur visible (via `densiteReference`), donc de
        // l'orientation de l'iPad. Il ne peut être qu'annoncé, pas écrit en dur.
        const utilisable =
          Number.isFinite(densiteReference) && densiteReference > 0;
        // Arrondis au dixième, comme le pas du curseur : sinon le moindre pixel
        // de reflow ré-émettrait l'évènement à chaque passe de mesure.
        const multExact = utilisable
          ? Math.round((base / densiteReference) * 10) / 10
          : null;
        // Point mort ARRONDI VERS LE BAS : la borne doit rester en deçà de la
        // valeur théorique, sinon on couperait le dernier dixième encore utile.
        const multPlancher =
          utilisable && Number.isFinite(densiteMin)
            ? Math.max(0.1, Math.floor((densiteMin / densiteReference) * 10) / 10)
            : null;

        // ⚠️ 14/08 — TRAIN COURT : remplir l'espace blanc, mais pas au-delà.
        // Quand la fiche entière tient déjà dans l'écran, il reste du vide en
        // bas. La mise à l'échelle doit alors étirer JUSTE ce qu'il faut pour
        // combler ce vide : le train entier reste visible d'un seul coup d'œil
        // et le scroll devient inutile. Étirer davantage le ferait déborder,
        // ce qui est exactement ce qu'on ne veut pas sur un parcours court.
        //
        // L'espace ajouté vaut somme(max(0, eff × distance − hauteur naturelle))
        // sur chaque segment : la fonction est monotone croissante mais brisée
        // par les max(), donc pas inversible directement. On la résout par
        // dichotomie — 40 itérations sur des additions, coût négligeable.
        const segments: Array<{ dist: number; gap: number }> = [];
        for (let k = 0; k < info.length - 1; k++) {
          const a = info[k];
          const b = info[k + 1];
          if (a.pk == null || b.pk == null) continue;
          const d = Math.abs(b.pk - a.pk);
          if (d <= 0) continue;
          segments.push({ dist: d, gap: b.top - a.top });
        }
        const ajoutPour = (eff: number) =>
          segments.reduce((s, sg) => s + Math.max(0, eff * sg.dist - sg.gap), 0);

        const hauteurNaturelle = table.offsetHeight; // gaps remis à 0 plus haut
        let sature = false;
        if (hauteurVisible > 0 && hauteurNaturelle < hauteurVisible) {
          const aCombler = hauteurVisible - hauteurNaturelle;
          if (ajoutPour(effEtalement) > aCombler) {
            let bas = 0;
            let haut = effEtalement;
            for (let it = 0; it < 40; it++) {
              const milieu = (bas + haut) / 2;
              if (ajoutPour(milieu) > aCombler) haut = milieu;
              else bas = milieu;
            }
            effEtalement = bas;
            // La fiche est SATURÉE : elle remplit déjà l'écran et le
            // multiplicateur demandé a été ramené au point de remplissage. Toute
            // valeur au-dessus donnera rigoureusement le même rendu — le curseur
            // n'a plus aucun effet, et TitleBar doit le dire au lieu d'offrir un
            // réglage inerte (constaté sur le 38510, 6 lignes : identique de
            // 0,5× à 8×).
            sature = true;
          }
        }

        // ── VERDICT D'EXACTITUDE ────────────────────────────────────────────
        // ⚠️ Émis ICI, APRÈS la dichotomie, et surtout PAS déduit dans TitleBar
        // d'une comparaison `multiplicateur ≥ seuil`. Sur un train court, la
        // dichotomie vient d'abaisser `effEtalement` en dessous de ce que le
        // multiplicateur demandait : la comparaison des multiplicateurs y
        // annonçait « proportionnel exact » alors que l'application avait
        // elle-même supprimé cette proportionnalité (constaté le 15/08 sur le
        // 38510 — seuil 0,9×, curseur calé dessus, vert affiché, densité réelle
        // au mieux la moitié). Seul ce point du code connaît la valeur finale.
        const exact = base > 0 && effEtalement >= base * 0.999;
        const signature = `${multExact}|${multPlancher}|${exact}|${sature}`;
        if (signature !== dernierMultExactRef.current) {
          dernierMultExactRef.current = signature;
          window.dispatchEvent(
            new CustomEvent("lim:ft-scale-exact", {
              detail: {
                multiplicateur: multExact,
                plancher: multPlancher,
                exact,
                sature,
              },
            })
          );
        }


        // 4) Pour chaque segment [k, k+1] : extra = max(0, voulu − naturel).
        for (let k = 0; k < info.length - 1; k++) {
          const a = info[k];
          const b = info[k + 1];
          if (a.pk == null || b.pk == null) continue;
          const dist = Math.abs(b.pk - a.pk);
          if (dist <= 0) continue;
          const naturalGap = b.top - a.top; // distance pixels réelle (gaps à 0)
          const desired = effEtalement * dist;
          const extra = Math.max(0, desired - naturalGap);
          const td = gapTdByIdx.get(a.idx);
          if (td) td.style.height = `${Math.round(extra)}px`;
        }
      }
      }

      // ── 5) BANDES DE SURLIGNAGE GÉOGRAPHIQUE DES NOTES ──────────────────────
      // Une note surlignée porte une zone kilométrique (« 619.500 al 619.933 »).
      // On la peint comme une BANDE VERTICALE couvrant les colonnes KM et
      // Établissements, à la place d'un simple fond sur la ligne de la note.
      //
      // ⚠️ Mesure APRÈS application des espacements : les `offsetTop` viennent
      // de changer. La conversion PK → pixel est une interpolation linéaire
      // entre lignes principales — exacte quand la fiche est à l'échelle (la
      // hauteur du segment est alors proportionnelle à la distance), seulement
      // indicative sinon (les hauteurs sont celles du contenu).
      //
      // Colonnes : la Vmax est volontairement EXCLUE. Elle porte déjà l'orange
      // des zones CSV, dont le sélecteur (`.ft-v-cell.ft-v-csv-full`, 2 classes)
      // l'emporterait de toute façon sur le pêche (1 classe).
      const post = measure().filter(
        (m): m is { idx: number; top: number; centre: number; pk: number } =>
          m.pk != null
      );

      // PK → pixel, par interpolation entre les 2 lignes principales encadrantes.
      // Déclaré ICI (et non dans le bloc des notes) car les bandes LTU l'utilisent
      // aussi. Renvoie null tant qu'on n'a pas 2 lignes mesurables.
      // ⚠️ CORRIGÉ le 13/08 — AGNOSTIQUE AU SENS.
      // Cette fonction supposait `post` trié en PK CROISSANTS. Depuis que la
      // fiche se lit dans le sens de la marche, un train nordSud produit un
      // ordre DÉCROISSANT (Perpignan 805.5 → Barcelone 621) : le premier test
      // `pk <= post[0].pk` devenait vrai pour presque tout PK, les deux bornes
      // d'une zone renvoyaient la même position, la hauteur était nulle et
      // TOUT était écarté — bandes LTV, bandes de notes, ET LE TEXTE DES NOTES.
      // Constaté en production le 13/08 : la note « 80 km/h en MODE SR et en
      // BSL » n'apparaissait plus du tout sur les trains 9711/9713/9715/38510.
      // ⚠️ 14/08 — ancré sur le CENTRE des lignes (cf. `measure`) : une ligne
      // représente un POINT kilométrique, pas son bord haut. L'ancrage sur
      // `offsetTop` faisait démarrer la bande LTV de Figueres sur le HAUT de la
      // ligne « Limite ADIF-LFPSA » — visuellement côté LFP (constat 14/08).
      const yAt = (pk: number): number | null => {
        if (post.length < 2) return null;
        const first = post[0];
        const last = post[post.length - 1];
        const croissant = last.pk >= first.pk;

        // Hors de la plage affichée : on plaque sur l'extrémité concernée.
        if (croissant ? pk <= first.pk : pk >= first.pk) return first.centre;
        if (croissant ? pk >= last.pk : pk <= last.pk) return last.centre;

        for (let k = 0; k < post.length - 1; k++) {
          const a = post[k];
          const b = post[k + 1];
          // Encadrement indépendant du sens.
          if (pk >= Math.min(a.pk, b.pk) && pk <= Math.max(a.pk, b.pk)) {
            const span = b.pk - a.pk;
            const f = span === 0 ? 0 : (pk - a.pk) / span;
            return a.centre + f * (b.centre - a.centre);
          }
        }
        return last.centre;
      };

      const bands: NoteBand[] = [];
      const overlays: NoteOverlay[] = [];
      const ticks: Array<{ top: number; left: number; width: number; tunnel: boolean }> = [];
      const tunnels: NoteBand[] = [];
      const dansTunnel = (km: number) =>
        TUNNEL_ZONES_PKINTERNAL.some((z) => km >= z.pkIntMin && km <= z.pkIntMax);
      // ⚠️ PROTOTYPE 26/10 — Colonne LTV DESSINÉE dans la partie gauche de la
      // cellule KM (élargie aux dépens d'Établissements), et NON insérée dans le
      // tableau : la position des colonnes est codée en dur à plusieurs endroits
      // dont la logique de marche (heure lue en `td:nth-child(6)`). Largeur =
      // fraction `--ltv-ratio` de la cellule KM (même variable que l'en-tête).
      const ltvStripPx = (kmCell: HTMLElement): number => {
        const r = parseFloat(getComputedStyle(table).getPropertyValue("--ltv-ratio"));
        return Math.round(kmCell.offsetWidth * (Number.isFinite(r) && r > 0 ? r : 0.3));
      };
      if (post.length >= 2) {
        const firstMain = table.querySelector<HTMLTableRowElement>("tr.ft-row-main");
        const cells = firstMain?.querySelectorAll<HTMLTableCellElement>("td");
        const kmCell = cells?.[2];
        const etabCell = cells?.[3];

        if (kmCell && etabCell) {
          // Emprise de la BANDE : KM + Établissements (Vmax exclue), à droite de
          // la colonne LTV dessinée.
          const strip = ltvStripPx(kmCell);
          const kmLeft = kmCell.offsetLeft + strip;
          const kmWidth = kmCell.offsetWidth - strip;
          const left = kmLeft;
          const width =
            etabCell.offsetLeft + etabCell.offsetWidth - kmLeft;

          // Graduations kilométriques : UNIQUEMENT quand la mise à l'échelle est
          // réellement active. Hors échelle, l'espacement des lignes ne traduit
          // aucune distance — des traits « au kilomètre » y seraient un mensonge.
          // ⚠️ 15/08 — Plus de condition sur le pli : la mise à l'échelle vaut
          // aussi en mode déplié, et c'est même là que le témoin de vie compte le
          // plus, la bande visible y étant courte.
          if (ftScale.enabled) {
            const pks = post
              .map((p) => p.pk)
              .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
            if (pks.length >= 2) {
              const tickLeft = kmLeft + 2;
              // 20 % de la colonne : moitié de la longueur d'origine (choix de
              // l'utilisateur après essai à l'écran, 14/08). Assez court pour
              // qu'aucune confusion avec une séparation de ligne ne soit possible.
              const tickWidth = Math.max(4, Math.round(kmWidth * 0.2));
              const premier = Math.ceil(Math.min(...pks));
              const dernier = Math.floor(Math.max(...pks));
              for (let km = premier; km <= dernier; km++) {
                const y = yAt(km);
                if (y === null) continue;
                ticks.push({ top: Math.round(y), left: tickLeft, width: tickWidth, tunnel: dansTunnel(km) });
              }
            }

            // Bandes de tunnel : colonne KM seule. `yAt` plaque un PK hors du
            // parcours affiché sur l'extrémité → hauteur nulle, écartée ; un
            // tunnel à cheval sur une extrémité est naturellement tronqué.
            for (const z of TUNNEL_ZONES_PKINTERNAL) {
              const y1 = yAt(z.pkIntMin);
              const y2 = yAt(z.pkIntMax);
              if (y1 === null || y2 === null) continue;
              const haut = Math.min(y1, y2);
              const h = Math.round(Math.abs(y2 - y1));
              if (h <= 0) continue;
              tunnels.push({ top: Math.round(haut), height: h, left: kmLeft, width: kmWidth });
            }
          }

          // Emprise du TEXTE : Établissements SEULEMENT. Le déborder sur la
          // colonne KM le ferait chevaucher les valeurs de PK, qui restent
          // affichées sous la bande (constaté à l'écran le 12/08).
          const textLeft = etabCell.offsetLeft;
          const textWidth = etabCell.offsetWidth;

          for (let n = 0; n < rawEntries.length; n++) {
            const e = rawEntries[n];
            const from = (e as any)?.noteZoneFrom as number | undefined;
            const to = (e as any)?.noteZoneTo as number | undefined;
            if (typeof from !== "number" || typeof to !== "number") continue;

            const y1 = yAt(from);
            const y2 = yAt(to);
            if (y1 === null || y2 === null) continue;

            // ⚠️ En sens décroissant, la borne BASSE de la zone est PLUS BAS à
            // l'écran : on ne peut pas supposer y2 > y1. On prend donc le haut
            // et la hauteur en valeur absolue.
            const yHaut = Math.min(y1, y2);
            const h = Math.round(Math.abs(y2 - y1));
            if (h <= 0) continue; // zone hors du parcours affiché

            // Le TEXTE se place en haut de la zone, qu'elle soit peinte ou non :
            // la zone commande le placement de toutes les notes qui en ont une.
            overlays.push({
              top: Math.round(yHaut),
              left: textLeft,
              width: textWidth,
              entryIndex: n,
            });

            // La PEINTURE, elle, reste pilotée par le seul champ `surligne`.
            if ((e as any)?.noteSurligne) {
              bands.push({ top: Math.round(yHaut), height: h, left, width });
            }
          }
        }
      }

      // ── 6) COLONNE LTV (prototype 26/10) ────────────────────────────────────
      // Colonne dessinée dans la partie gauche de la cellule KM (cf.
      // `ltvStripPx`), coupée en deux demi-colonnes VOIES PAIRES / IMPAIRES.
      // Sens PK croissants (Barcelone → Perpignan) : paire à GAUCHE, impaire à
      // droite ; sens inverse : l'inverse (géographie réelle vue du conducteur).
      // Chevauchements sur une même demi-colonne : fusionnés en une teinte
      // uniforme (pas d'échelle de gravité involontaire) ; chaque LTV garde son
      // inscription « vitesse voie » à son entrée. Affichée avec ou sans mise à
      // l'échelle, comme les anciennes bandes LTV.
      const ltv: NoteBand[] = [];
      const ltvLbl: Array<{ top: number; left: number; text: string; color: number }> = [];
      const ltvEdg: Array<{ top: number; left: number; width: number; color: number }> = [];
      let sep: { left: number; mid: number; height: number } | null = null;
      if (post.length >= 2) {
        const firstMain = table.querySelector<HTMLTableRowElement>("tr.ft-row-main");
        const cells = firstMain?.querySelectorAll<HTMLTableCellElement>("td");
        const kmCell = cells?.[2];

        if (kmCell) {
          const strip = ltvStripPx(kmCell);
          const half = strip / 2;
          const x0 = kmCell.offsetLeft;
          sep = { left: x0 + strip, mid: Math.round(x0 + half), height: table.offsetHeight };

          const croissant = post[post.length - 1].pk >= post[0].pk;
          const gauche: "pair" | "impair" = croissant ? "pair" : "impair";

          const num = (v: unknown): number | null => {
            const n = parseFloat(String(v ?? "").trim().replace(",", "."));
            return Number.isFinite(n) ? n : null;
          };

          // Voie(s) concernée(s) : règle commune aux deux vues (src/lib/ltvVoie.ts).
          const voies = ltvVoies;

          const raw: Record<"pair" | "impair", Array<{ top: number; bottom: number }>> = { pair: [], impair: [] };
          const zones: Array<{ row: FtLtvRowForFtDisplay; haut: number; bas: number }> = [];
          for (const row of ftLtvRows) {
            const a = num(row.kmIni);
            const b = num(row.kmFin);
            if (a === null || b === null) continue;
            const y1 = yAt(Math.min(a, b));
            const y2 = yAt(Math.max(a, b));
            if (y1 === null || y2 === null) continue;
            // En sens décroissant, le PK le plus petit est plus BAS à l'écran.
            const haut = Math.min(y1, y2);
            const bas = Math.max(y1, y2);
            if (bas - haut <= 0) continue; // hors du parcours affiché
            zones.push({ row, haut, bas });
          }
          // Une COULEUR par LTV (26/10) pour son inscription ET ses traits de
          // début/fin, le surlignage restant orange : on suit chaque LTV de bout
          // en bout même imbriquée. Attribuées dans l'ordre de lecture → deux
          // LTV voisines ou imbriquées n'ont jamais la même.
          zones.sort((x, y) => x.haut - y.haut || x.bas - y.bas);
          zones.forEach(({ row, haut, bas }, idx) => {
            const color = idx % LTV_COLOR_COUNT;
            const v = voies(row);
            for (const c of v.cotes) {
              raw[c].push({ top: haut, bottom: bas });
              // Traits de DÉBUT et de FIN propres à chaque LTV, posés avant la
              // fusion : une LTV imbriquée garde ses limites visibles même
              // fondue dans la teinte d'une autre.
              const l = Math.round(c === gauche ? x0 : x0 + half);
              ltvEdg.push({ top: Math.round(haut), left: l, width: Math.round(half), color });
              ltvEdg.push({ top: Math.round(bas), left: l, width: Math.round(half), color });
            }
            // L'entrée de zone est en HAUT : la fiche se lit dans le sens de la marche.
            ltvLbl.push({ top: Math.round(haut), left: x0, text: `${String(row.speed ?? "").trim()} ${v.label}`.trim(), color });
          });

          // Fusion par demi-colonne. Seuil en PIXELS : s'adapte à l'échelle.
          const MERGE_GAP_PX = 2;
          for (const cote of ["pair", "impair"] as const) {
            const left = Math.round(cote === gauche ? x0 : x0 + half);
            const width = Math.round(half);
            const fusion: NoteBand[] = [];
            raw[cote].sort((x, y) => x.top - y.top);
            for (const r of raw[cote]) {
              const last = fusion[fusion.length - 1];
              if (last && r.top - (last.top + last.height) < MERGE_GAP_PX) {
                last.height = Math.round(Math.max(last.top + last.height, r.bottom) - last.top);
              } else {
                fusion.push({ top: Math.round(r.top), height: Math.round(r.bottom - r.top), left, width });
              }
            }
            ltv.push(...fusion);
          }

          // Inscriptions qui démarrent au même endroit : empilées, jamais superposées.
          ltvLbl.sort((x, y) => x.top - y.top);
          for (let k = 1; k < ltvLbl.length; k++) {
            if (ltvLbl[k].top < ltvLbl[k - 1].top + 12) ltvLbl[k].top = ltvLbl[k - 1].top + 12;
          }
        }
      }

      setLtvBands((prev) =>
        JSON.stringify(prev) === JSON.stringify(ltv) ? prev : ltv
      );
      setLtvLabels((prev) =>
        JSON.stringify(prev) === JSON.stringify(ltvLbl) ? prev : ltvLbl
      );
      setLtvSep((prev) =>
        JSON.stringify(prev) === JSON.stringify(sep) ? prev : sep
      );
      setLtvEdges((prev) =>
        JSON.stringify(prev) === JSON.stringify(ltvEdg) ? prev : ltvEdg
      );
      setNoteBands((prev) =>
        JSON.stringify(prev) === JSON.stringify(bands) ? prev : bands
      );
      setNoteOverlays((prev) =>
        JSON.stringify(prev) === JSON.stringify(overlays) ? prev : overlays
      );
      setKmTicks((prev) =>
        JSON.stringify(prev) === JSON.stringify(ticks) ? prev : ticks
      );
      setTunnelBands((prev) =>
        JSON.stringify(prev) === JSON.stringify(tunnels) ? prev : tunnels
      );

      // ⚠️ Les espacements viennent de déplacer les lignes : toute la géométrie
      // des étiquettes du scroll intelligent est périmée à cet instant précis.
      // Recalcul explicite ici, en plus de l'observateur, pour ne pas dépendre
      // du seul reflow.
      recalculerEtiquettes();
    };

    const raf = requestAnimationFrame(apply);
    const t0 = window.setTimeout(apply, 0);
    const t1 = window.setTimeout(apply, 120);
    window.addEventListener("resize", apply);
    window.addEventListener("lim:pdf-mode-change", apply as EventListener);
    window.addEventListener("ltv:layout-stable", apply as EventListener);
    window.addEventListener(
      "lim:infos-ltv-fold-change",
      apply as EventListener
    );
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t0);
      window.clearTimeout(t1);
      window.removeEventListener("resize", apply);
      window.removeEventListener("lim:pdf-mode-change", apply as EventListener);
      window.removeEventListener("ltv:layout-stable", apply as EventListener);
      window.removeEventListener(
        "lim:infos-ltv-fold-change",
        apply as EventListener
      );
    };
  }, [ftScale, rawEntries, infosLtvFolded, ftLtvRows, recalculerEtiquettes]);

  // ⚠️ Le relevé de diagnostic `ft:scroll-intelligent` (14/08) a été RETIRÉ ici
  // avec la refonte : il journalisait le contenu texte des cellules pour savoir
  // quelle ligne avait accepté de porter la valeur. Les cellules sont vides
  // désormais, et il n'y a plus de ligne d'accueil à surveiller — le relevé
  // n'aurait plus rien constaté que du vide.

  const ltvNotesByRowIndex = useMemo(() => {
    const result = new Map<number, Array<{ text: string; pkA: number; pkB: number }>>();

    if (isOdd === null || ftLtvRows.length === 0 || rawEntries.length === 0) {
      return result;
    }

    const parsePk = (value: unknown): number | null => {
      if (value === null || value === undefined) return null;

      const text = String(value).trim().replace(",", ".");
      if (!text) return null;

      const n = Number(text);
      return Number.isFinite(n) ? n : null;
    };

    const cleanLtvText = (value: unknown): string => {
      return String(value ?? "")
        .replace(/\s+/g, " ")
        .trim();
    };

    const isPkIncreasing = isOdd === true;

    const findTargetRowIndex = (ltvEntryPk: number): number | null => {
      let candidateIndex: number | null = null;
      let firstAdifIndex: number | null = null;

      for (let i = 0; i < rawEntries.length; i++) {
        const entry = rawEntries[i] as any;
        if (!entry || entry.isNoteOnly) continue;

        // ⚠️ CORRIGÉ le 14/08 — éligible = toute ligne qui PORTE un pk_adif,
        // au lieu de filtrer sur l'étiquette réseau. La ligne « Limite
        // ADIF-LFPSA » porte les DEUX PK mais est étiquetée LFP (premier champ
        // présent dans le sens de marche) : l'ancien filtre la sautait, aucune
        // ligne ADIF n'atteignait 752.309, et le repli accrochait la LTV de
        // Figueres à la gare elle-même — les lignes orange pendaient SOUS
        // FIGUERES alors que la zone commence AVANT (constat utilisateur 14/08).
        const rowPk = parsePk(entry.pk_adif);
        if (rowPk === null) continue;

        if (firstAdifIndex === null) {
          firstAdifIndex = i;
        }

        if (isPkIncreasing) {
          if (rowPk <= ltvEntryPk) {
            candidateIndex = i;
          }
        } else {
          if (rowPk >= ltvEntryPk) {
            candidateIndex = i;
          }
        }
      }

      return candidateIndex ?? firstAdifIndex;
    };

    for (const row of ftLtvRows) {
      const pkIni = parsePk(row.kmIni);
      const pkFin = parsePk(row.kmFin);

      if (pkIni === null || pkFin === null) continue;

      const ltvEntryPk = isPkIncreasing
        ? Math.min(pkIni, pkFin)
        : Math.max(pkIni, pkFin);

      const targetRowIndex = findTargetRowIndex(ltvEntryPk);
      if (targetRowIndex === null) continue;

      const speed = String(row.speed ?? "").trim();
      const kmIniText = String(row.kmIni ?? "").trim();
      const kmFinText = String(row.kmFin ?? "").trim();
      const observationText = cleanLtvText(row.observaciones);

      const prefix = speed ? `LTV${speed}` : "LTV";
      const noteBase = isPkIncreasing
        ? `${prefix} PK ${kmFinText} → ${kmIniText}`
        : `${prefix} PK ${kmIniText} → ${kmFinText}`;
const note = observationText
  ? `${noteBase} — ${observationText}`
  : noteBase;

      if (!result.has(targetRowIndex)) {
        result.set(targetRowIndex, []);
      }

      result.get(targetRowIndex)!.push({ text: note, pkA: pkIni, pkB: pkFin });
    }

    console.log(
      "[FT][LTV NOTES JSON]",
      JSON.stringify(
        Array.from(result.entries()).map(([rowIndex, notes]) => ({
          rowIndex,
          pk: rawEntries[rowIndex]?.pk ?? null,
          dependencia: rawEntries[rowIndex]?.dependencia ?? null,
          notes: notes.map((n) => n.text),
        }))
      )
    );

    return result;
  }, [ftLtvRows, rawEntries, isOdd]);

  useEffect(() => {
    if (trainNumber === null) return;

    const parsePkForLtvRange = (value: unknown): number | null => {
      if (value === null || value === undefined) return null;

      const text = String(value).trim().replace(",", ".");
      if (!text) return null;

      const n = Number(text);
      return Number.isFinite(n) ? n : null;
    };

    const pkValues = rawEntries
      .filter((entry) => !entry.isNoteOnly)
      .map((entry) => parsePkForLtvRange((entry as any).pk))
      .filter((pk): pk is number => pk !== null);

    if (pkValues.length === 0) return;

    const firstPk = pkValues[0];
    const lastPk = pkValues[pkValues.length - 1];
    const minPk = Math.min(firstPk, lastPk);
    const maxPk = Math.max(firstPk, lastPk);

    const detail = {
      trainNumber,
      routeStart,
      routeEnd,
      firstPk,
      lastPk,
      minPk,
      maxPk,
      source: "ft",
    };

    (window as any).__limLastFtRoutePkRange = detail;

    window.dispatchEvent(
      new CustomEvent("ft:route-pk-range", {
        detail,
      })
    );

    console.log("[FT] ft:route-pk-range", detail);

    logTestEvent("ft:route-pk-range", detail);
  }, [rawEntries, trainNumber, routeStart, routeEnd]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    // Changement de fiche : les segments sont neufs, leur géométrie aussi.
    // ⚠️ Un seul calcul fait autorité (`recalculerEtiquettes`). Ce bloc a déjà
    // dupliqué mot pour mot un calcul concurrent le 14/08, et la copie écrivait
    // un résultat incomplet : le scroll intelligent restait aveugle jusqu'au
    // premier défilement. Ne jamais recalculer ici « en plus ».
    const raf = requestAnimationFrame(() => recalculerEtiquettes());
    return () => cancelAnimationFrame(raf);
  }, [rawEntries, recalculerEtiquettes]);
  
  // Trouve l'index de la ligne FT correspondant au PK GPS,
  // en prenant la dernière ligne "atteinte" (en amont) dans le sens du parcours.
// ─────────────────────────────────────────────────────────────────────────────
// 10/10 — PLACEMENT DES LIGNES SUR L'ABSCISSE s_km DU MOTEUR GPS.
// L'ancienne recherche (findRowIndexFromPk, conservée en repli) devine le réseau d'après la
// VALEUR du PK : le PK 2,0 du raccordement y passe pour du LFP et la ligne active est revenue
// à « Saut de Mouton » (recalage +4 puis -1 en une minute, 9705 du 10/10). Ici chaque ligne
// est convertie en s_km par les ancres du moteur selon SA colonne réseau, et comparée au s_km
// du fix, continu et sans ambiguïté. Priorité LFP > RAC > RFN > ADIF (le pk_rac 4,5 de
// « Limite LGV-Rac » dépasse le raccordement de 2,1 km connu du moteur).
// ─────────────────────────────────────────────────────────────────────────────
function rowSKmOf(e: any): number | null {
  if (!e || e.isNoteOnly) return null;
  const p = (v: any): number | null => {
    if (v == null) return null;
    const s = String(v).trim().replace(",", ".");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const lfp = p(e.pk_lfp);
  if (lfp != null) return sKmFromNetworkPk("LFP", lfp);
  const rac = p(e.pk_rac);
  if (rac != null) return sKmFromNetworkPk("RAC", rac);
  const rfn = p(e.pk_rfn);
  if (rfn != null) return sKmFromNetworkPk("RFN", rfn);
  const adif = p(e.pk_adif);
  if (adif != null) return sKmFromNetworkPk("ADIF", adif);
  const main = p(e.pk);
  if (main == null) return null;
  if (main >= 752.4) {
    // PK « interne » continu (fiche fusionnée sans colonnes réseau) : ADIF prolongé.
    const sLimite = sKmFromNetworkPk("ADIF", 752.4);
    return sLimite != null ? sLimite + (main - 752.4) : null;
  }
  return sKmFromNetworkPk(main >= 600 ? "ADIF" : main >= 300 ? "RFN" : "LFP", main);
}

function rowSKmList(): (number | null)[] {
  const key = rawEntries as unknown as object;
  let list = ROW_SKM_CACHE.get(key);
  if (!list) {
    list = rawEntries.map((e) => rowSKmOf(e as any));
    ROW_SKM_CACHE.set(key, list);
  }
  return list;
}

function findRowIndexFromS(targetS: number | null): number | null {
  if (targetS == null || !Number.isFinite(targetS)) return null;
  const list = rowSKmList();
  let firstS: number | null = null;
  let lastS: number | null = null;
  for (const s of list) if (s != null) { firstS = s; break; }
  for (let i = list.length - 1; i >= 0; i--) if (list[i] != null) { lastS = list[i]; break; }
  if (firstS == null || lastS == null) return null;
  const increasing = lastS >= firstS;
  // Dernière ligne atteinte dans le sens du tableau.
  let candidate: number | null = null;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s == null) continue;
    if (increasing ? s <= targetS : s >= targetS) candidate = i;
  }
  if (candidate == null) {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s == null) continue;
      const d = Math.abs(s - targetS);
      if (d < best) { best = d; candidate = i; }
    }
  }
  return candidate;
}

function findRowIndexFromPk(targetPk: number | null): number | null {
  if (targetPk == null || !Number.isFinite(targetPk)) return null;

  type NetRef = "ADIF" | "LFP" | "RAC" | "RFN";

  // ------------------------------------------------------------------
  // ✅ Unification PK → "ADIF fictif" (copié de FTFrance.tsx)
  //    - ADIF/LFP : 752.4 ADIF ↔ 44.4 LFP
  //    - LGV/RAC  : 796.8 fictif ↔ 0 LFP ↔ 2.9 RAC
  //    - RAC/RFN  : 799.7 fictif ↔ 0 RAC ↔ 471.0 RFN
  // ------------------------------------------------------------------
  const ANCHOR_ADIF_LFP_ADIF = 752.4;
  const ANCHOR_ADIF_LFP_LFP = 44.4;

  const ANCHOR_LGV_RAC_FICTIF = 796.8;
  const ANCHOR_LGV_RAC_LFP = 0.0;
  const ANCHOR_LGV_RAC_RAC = 2.9;

  const ANCHOR_RAC_RFN_FICTIF = 799.7;
  const ANCHOR_RAC_RFN_RAC = 0.0;
  const ANCHOR_RAC_RFN_RFN = 471.0;

  const parsePk = (v: any): number | null => {
    if (v == null) return null;
    const s = String(v).trim().replace(",", ".");
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };

  const detectRefFromPkValue = (pk: number): NetRef => {
    // même heuristique que FTFrance.tsx
    if (pk >= 600) return "ADIF";
    if (pk >= 300) return "RFN";
    return "LFP";
  };

  const pkToFictif = (pk: number, ref: NetRef): number | null => {
    if (!Number.isFinite(pk)) return null;

    if (ref === "ADIF") return pk;

    if (ref === "LFP") {
      // 44.4 LFP ↔ 752.4 fictif, et 0 LFP ↔ 796.8 fictif
      return ANCHOR_ADIF_LFP_ADIF + (ANCHOR_ADIF_LFP_LFP - pk);
    }

    if (ref === "RAC") {
      // 2.9 RAC ↔ 796.8 fictif, et 0 RAC ↔ 799.7 fictif
      return ANCHOR_LGV_RAC_FICTIF + (ANCHOR_LGV_RAC_RAC - pk);
    }

    // RFN : 471.0 RFN ↔ 799.7 fictif
    return ANCHOR_RAC_RFN_FICTIF + (ANCHOR_RAC_RFN_RFN - pk);
  };

  // ------------------------------------------------------------------
  // ✅ FT row → fictif
  // Important : on privilégie pk_lfp / pk_rfn / pk_adif / pk_rac quand présents
  // (car e.pk peut rester “ADIF” sur des lignes France dans la FT fusionnée)
  // ------------------------------------------------------------------
  const getRowPkFictif = (e: any): number | null => {
    if (!e || e.isNoteOnly) return null;

    // 1) si une colonne réseau est présente, elle prime (comme pkAlt dans FTFrance)
    const pkRac = parsePk(e.pk_rac ?? null);
    if (pkRac != null) return pkToFictif(pkRac, "RAC");

    const pkLfp = parsePk(e.pk_lfp ?? null);
    if (pkLfp != null) return pkToFictif(pkLfp, "LFP");

    const pkRfn = parsePk(e.pk_rfn ?? null);
    if (pkRfn != null) return pkToFictif(pkRfn, "RFN");

    const pkAdif = parsePk(e.pk_adif ?? null);
    if (pkAdif != null) return pkToFictif(pkAdif, "ADIF");

    // 2) fallback : on détecte la ref depuis e.pk (comme FTFrance sur row.pk)
    const pkMain = parsePk(e.pk ?? null);
    if (pkMain == null) return null;

    const ref = detectRefFromPkValue(pkMain);
    return pkToFictif(pkMain, ref);
  };

  // GPS → fictif (même logique que FTFrance)
  const gpsRef = detectRefFromPkValue(targetPk);
  const gpsFictif = pkToFictif(targetPk, gpsRef);
  if (gpsFictif == null) return null;

  // ------------------------------------------------------------------
  // Recherche : dernière ligne atteinte (sens du tableau détecté automatiquement)
  // - si u augmente avec i : on prend la dernière ligne telle que u <= gpsFictif
  // - si u diminue avec i : on prend la dernière ligne telle que u >= gpsFictif
  // ------------------------------------------------------------------
  let candidateIndex: number | null = null;

  // Détecter le sens global du tableau (u croissant ou décroissant)
  let firstU: number | null = null;
  let lastU: number | null = null;

  for (let i = 0; i < rawEntries.length; i++) {
    const u = getRowPkFictif(rawEntries[i] as any);
    if (u == null) continue;
    firstU = u;
    break;
  }

  for (let i = rawEntries.length - 1; i >= 0; i--) {
    const u = getRowPkFictif(rawEntries[i] as any);
    if (u == null) continue;
    lastU = u;
    break;
  }

  const isIncreasing =
    firstU != null && lastU != null ? lastU >= firstU : true;

  for (let i = 0; i < rawEntries.length; i++) {
    const u = getRowPkFictif(rawEntries[i] as any);
    if (u == null) continue;

    if (isIncreasing) {
      if (u <= gpsFictif) candidateIndex = i;
    } else {
      if (u >= gpsFictif) candidateIndex = i;
    }
  }

  // fallback : plus proche en fictif
  if (candidateIndex == null) {
    let bestIndex: number | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;

    for (let i = 0; i < rawEntries.length; i++) {
      const u = getRowPkFictif(rawEntries[i] as any);
      if (u == null) continue;

      const d = Math.abs(u - gpsFictif);
      if (d < bestDelta) {
        bestDelta = d;
        bestIndex = i;
      }
    }

    candidateIndex = bestIndex;
  }

  return candidateIndex;
}

  function resolveHoraForRowIndex(rowIndex: number): string {
    const entry = rawEntries[rowIndex];
    if (!entry) return "";

    // 1) Heure portée par la ligne elle-même.
    //
    // ⚠️ CORRIGÉ le 13/08. Cette étape lisait `entry.hora`, un champ que
    // l'adaptateur 2026 ne remplit PLUS depuis le retrait du pont de
    // compatibilité (11/08). Elle échouait donc pour TOUTES les lignes, et la
    // fonction retombait sur ses replis — dont aucun ne s'applique en Espagne.
    // Conséquence constatée en ligne le 13/08 : plus aucune ligne ADIF n'était
    // éligible au standby (cliquer sur Gérone posait le standby sur la ligne
    // suivante), et tout ce qui dépend de cette heure était affecté.
    //
    // Priorité DÉPART → PASSAGE → ARRIVÉE : c'est l'équivalent exact de l'ancien
    // `hora`, qui valait l'heure de départ dans les gares d'arrêt et l'heure de
    // passage ailleurs. Les appelants retrouvent donc leur comportement d'avant
    // la migration.
    //
    // 🔜 À AFFINER : la bonne heure dépend de la QUESTION posée — un recalage de
    // delta à l'arrivée veut l'heure d'ARRIVÉE, pas celle de départ. Les 9 sites
    // d'appel doivent être audités un par un et différenciés au cas par cas.
    const horaLigne = horaFromEntry2026(entry);
    if (horaLigne) return horaLigne;

    // 1bis) Hora France (RFN/LFP) via ftFranceTimes (même logique que l'affichage)
    const net = (entry as any).network as ("RFN" | "LFP" | "ADIF" | undefined);

    if (net === "RFN" || net === "LFP") {
      const sitKm =
        net === "RFN"
          ? ((entry as any).pk_rfn ?? "")
          : net === "LFP"
            ? ((entry as any).pk_lfp ?? "")
            : "";

      const pkKey = (sitKm ?? "").toString().replace(".", ",");
      const horaFrance = getFtFranceHhmm(trainNumber, pkKey);

      if (typeof horaFrance === "string" && horaFrance.trim().length > 0) {
        return horaFrance.trim();
      }
    }

    // 2) Sinon, on reconstruit le mapping "ligne éligible" ↔ heuresDetectees
    const eligibleIndices: number[] = [];

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      if (e.isNoteOnly) continue;

      const s = (e.pk ?? "").toString().trim();
      const d = (e.dependencia ?? "").toString().trim();

      if (s.length > 0 && d.length > 0) {
        eligibleIndices.push(i);
      }
    }

    const pos = eligibleIndices.indexOf(rowIndex);
    if (pos === -1) return "";
    if (pos >= heuresDetectees.length) return "";

    const mappedHora = heuresDetectees[pos];
    return typeof mappedHora === "string" ? mappedHora.trim() : "";
  }

  // -- écoute des positions GPS projetées (évènement gps:position)
  useEffect(() => {
    // --- helper : trouver la gare commerciale la plus proche (via arrivalEventsRef) ---
    const findNearestCommercialStopRowIndex = (
      targetPk: number,
      maxDeltaKm: number,
      opts?: { includeDepartureOnly?: boolean }
    ): { rowIndex: number; deltaKm: number } | null => {
      // 30/09 — l'ORIGINE (heure de depart seule) n'est candidate que sur demande :
      // pour l'armement d'un arret GPS (le depart y sera recale sur l'heure de depart),
      // pas pour le stand-by automatique freeze-red, qui poserait sinon un stand-by
      // a l'origine sur un simple clignotement du GPS avant le Play.
      const stops: { rowIndex: number }[] = [
        ...(arrivalEventsRef.current || []),
        ...(opts?.includeDepartureOnly ? departureOnlyRowsRef.current || [] : []),
      ];
      if (stops.length === 0) return null;

      let bestRow: number | null = null;
      let bestDelta = Number.POSITIVE_INFINITY;

      // ⚠️ 21/08 — COMPARAISON EN U, PAS EN PK BRUT.
      // Avant, on comparait le PK annoncé par le GPS au champ `entry.pk` de la
      // fiche. Ça ne marche qu'en territoire ADIF, où les deux coïncident. À
      // Perpignan le GPS annonce un PK RFN (467,5) tandis que la fiche porte le
      // PK interne (805,5) : 338 km d'écart, aucune gare trouvée, donc aucun
      // arrêt armé et aucun départ détecté. En U les deux valent 802,6.
      // Contrôle de non-régression : en ADIF U == PK, les écarts y sont
      // inchangés au mètre près (Figueres restait à 82 m avant comme après).
      const targetU = pkToU(targetPk, guessNetFromPk(targetPk));

      for (const s of stops) {
        const rowIndex = s?.rowIndex;
        if (typeof rowIndex !== "number") continue;

        const rowU = getRowU(rawEntries[rowIndex]);
        if (rowU == null) continue;

        const d = Math.abs(rowU - targetU);
        if (d < bestDelta) {
          bestDelta = d;
          bestRow = rowIndex;
        }
      }

      if (bestRow == null) return null;
      if (bestDelta > maxDeltaKm) return null;

      return { rowIndex: bestRow, deltaKm: bestDelta };
    };
    findNearestStopRef.current = findNearestCommercialStopRowIndex; // 11/11 — pour le filet

    const handler = (e: Event) => {
      const ce = e as CustomEvent<any>;
      const detail = ce.detail || {};

      // On mémorise brut pour l'instant (lat, lon, pk, etc.)
      lastGpsPositionRef.current = detail as GpsPosition;

      // Réseau (ADIF/LFP/RFN) déduit de s_km — MÊME base que le moteur PK et que la
      // bascule du numéro (fiable, monotone). Diffusé au bloc info (catégorie), au
      // changement seulement. Pas de s_km valide (tunnel/GPS perdu) → pas d'émission,
      // donc la catégorie reste gelée jusqu'au retour du GPS (comportement voulu).
      const netSkm = networkFromSkm((detail as any).s_km);
      if (netSkm && lastEmittedNetworkRef.current !== netSkm) {
        lastEmittedNetworkRef.current = netSkm;
        window.dispatchEvent(
          new CustomEvent("lim:network-change", { detail: { network: netSkm } })
        );
      }

      // ✅ DEBUG GPS (throttled) : 1 log / 2s, ou si changement réseau / acceptedMode, ou relock
      const dbg = gpsDebugRef.current;
      const net = (detail as any)?.network ?? null;

      const pkRawNum =
        typeof (detail as any).pk === "number" && Number.isFinite((detail as any).pk)
          ? ((detail as any).pk as number)
          : null;

      const acceptedModeLocal = (detail as any)?.pkDecision?.acceptedMode ?? null;
      const isRelockLocal = acceptedModeLocal === "relock";
      const nowDbg = Date.now();

      const shouldLog =
        isRelockLocal ||
        dbg.lastNet !== net ||
        dbg.lastAcceptedMode !== acceptedModeLocal ||
        nowDbg - dbg.lastLogTs >= 2000;

      if (shouldLog) {
        dbg.lastLogTs = nowDbg;
        dbg.lastNet = net;
        dbg.lastAcceptedMode = acceptedModeLocal;
        dbg.lastPkRaw = pkRawNum;
                // ✅ Buffer des derniers logs pour pouvoir les relire après (sans captures)
        const w = window as any;
        if (!Array.isArray(w.__ftGpsBase)) w.__ftGpsBase = [];
        w.__ftGpsBase.push({
          at: Date.now(),
          pk: pkRawNum,
          network: net,
          acceptedMode: acceptedModeLocal,
          onLine: (detail as any)?.onLine ?? null,
          ts: (detail as any)?.timestamp ?? null,
          keys: Object.keys(detail),
          pkDecision: (detail as any)?.pkDecision ?? null,
          // candidats éventuels de "position continue"
          s_km: (detail as any)?.s_km ?? null,
          distance_m: (detail as any)?.distance_m ?? null,
          abs: (detail as any)?.abs ?? null,
          ribbonKm: (detail as any)?.ribbonKm ?? null,
        });
        if (w.__ftGpsBase.length > 60) w.__ftGpsBase.splice(0, w.__ftGpsBase.length - 60);

        console.log("[FT][gps] base", {
          pk: pkRawNum,
          network: net,
          acceptedMode: acceptedModeLocal,
          onLine: (detail as any)?.onLine ?? null,
          ts: (detail as any)?.timestamp ?? null,

          // 🔎 Pour savoir si on a déjà une référence "continue" (PK internal)
          keys: Object.keys(detail),

          pkDecision: (detail as any)?.pkDecision ?? null,

          pkInternal: (detail as any)?.pkInternal ?? null,
          pk_internal: (detail as any)?.pk_internal ?? null,
          pkInt: (detail as any)?.pkInt ?? null,

          s_km: (detail as any)?.s_km ?? null,
          skm: (detail as any)?.skm ?? null,
          abs: (detail as any)?.abs ?? null,
          ribbonKm: (detail as any)?.ribbonKm ?? null,
          chainage: (detail as any)?.chainage ?? null,
        });
      }

// PK brut reçu
const pkRaw = (detail as any).pk as number | null | undefined;
// PK "utilisable" (peut être forcé à null par le garde-fou)
let pk: number | null =
  typeof pkRaw === "number" && Number.isFinite(pkRaw) ? pkRaw : null;

// ✅ info moteur PK : permet d’ignorer le garde-fou FT lors d’une bascule de référentiel
const acceptedMode = (detail as any)?.pkDecision?.acceptedMode ?? null;
const isRelock = acceptedMode === "relock";


      // --- Qualité GPS + machine d'états (RED / ORANGE / GREEN) + hystérésis ---
      const nowTs = Date.now();

      const hasGpsFix =
        typeof (detail as any).lat === "number" &&
        typeof (detail as any).lon === "number";

      const onLine = !!(detail as any).onLine;

      // Fraîcheur : on prend le timestamp fourni si dispo, sinon "maintenant"
      const sampleTs =
        typeof (detail as any).timestamp === "number"
          ? (detail as any).timestamp
          : nowTs;

      lastGpsSampleAtRef.current = sampleTs;

      // Mémoriser s_km pour le garde-fou tunnel (mode GPS bloqué en zone tunnel)
      const rawSKm = (detail as any).s_km;
      if (typeof rawSKm === "number" && Number.isFinite(rawSKm)) lastGpsSKmRef.current = rawSKm;
      // 01/10 — vitesse sur fixes précis, fenêtre ≥ 8 s (ruban de 25 m → paliers sinon).
      {
        const accV = (detail as any).accuracy;
        if (typeof rawSKm === "number" && Number.isFinite(rawSKm) && typeof accV === "number" && accV <= 50) {
          const prev = lastSpeedFixRef.current;
          if (!prev) lastSpeedFixRef.current = { t: sampleTs, s: rawSKm };
          else if (sampleTs - prev.t >= 8000) {
            const v = Math.abs(rawSKm - prev.s) / ((sampleTs - prev.t) / 3600000);
            if (Number.isFinite(v) && v <= 350) lastGpsSpeedKmhRef.current = v;
            lastSpeedFixRef.current = { t: sampleTs, s: rawSKm };
          }
        }
      }

      const ageSec = Math.max(0, (nowTs - sampleTs) / 1000);
      const isStale = ageSec > GPS_FRESH_SEC;

      // ===== GARDE-FOU "SAUT DE PK" =====
      // Objectif : si un saut énorme arrive, on ne pilote plus la FT avec ce PK.
      // On force ORANGE et on attend de retrouver une cohérence.
      const speedKmPerSec = GPS_JUMP_MAX_SPEED_KMH / 3600;

      const lastCoherentPk = lastCoherentPkRef.current;
      const lastCoherentTs = lastCoherentTsRef.current;

      // ✅ NOUVEAU :
      // On privilégie la dernière référence "accepted" fournie par pkDecision
      // quand elle est exploitable, car elle peut mieux représenter la continuité
      // réelle à travers un tunnel que le dernier "coherent" local.
      const pkDecisionObj =
        detail && typeof (detail as any).pkDecision === "object"
          ? (detail as any).pkDecision
          : null;

      const lastAcceptedPkFromDecision =
        pkDecisionObj && typeof pkDecisionObj.lastAcceptedPk === "number" && Number.isFinite(pkDecisionObj.lastAcceptedPk)
          ? pkDecisionObj.lastAcceptedPk
          : null;

      const lastAcceptedAtMsFromDecision =
        pkDecisionObj && typeof pkDecisionObj.lastAcceptedAtMs === "number" && Number.isFinite(pkDecisionObj.lastAcceptedAtMs)
          ? pkDecisionObj.lastAcceptedAtMs
          : null;

      // ✅ Base de comparaison utilisée pour détecter le saut :
      // priorité au dernier "accepted", sinon fallback sur le dernier "coherent".
      const jumpRefPk =
        lastAcceptedPkFromDecision != null ? lastAcceptedPkFromDecision : lastCoherentPk;

      const jumpRefTs =
        lastAcceptedAtMsFromDecision != null && lastAcceptedAtMsFromDecision > 0
          ? lastAcceptedAtMsFromDecision
          : lastCoherentTs;

      const jumpRefSource =
        lastAcceptedPkFromDecision != null &&
        lastAcceptedAtMsFromDecision != null &&
        lastAcceptedAtMsFromDecision > 0
          ? "lastAccepted"
          : "lastCoherent";

      // Détection uniquement si on a un point de référence précédent, un PK courant,
      // et un fix sur la ligne non-stale.
      let pkJumpSuspect = false;

      if (
        !isRelock &&
        hasGpsFix &&
        onLine &&
        !isStale &&
        pk != null &&
        jumpRefPk != null &&
        jumpRefTs > 0
      ) {
        const dtSecRaw = Math.max(0, (sampleTs - jumpRefTs) / 1000);
        // ✅ On évite le “trou” à 0.99s : on détecte quand même,
        // en bornant juste le dt utilisé pour la tolérance.
        const dtSec = Math.max(dtSecRaw, GPS_JUMP_MIN_ELAPSED_SEC);

        const maxDeltaKm = GPS_JUMP_BASE_TOLERANCE_KM + speedKmPerSec * dtSec;
        const dPk = Math.abs(pk - jumpRefPk);

        if (dPk > maxDeltaKm) {
          pkJumpSuspect = true;
        }
      }

      // Entrée en garde-fou : on se base sur la référence utilisée pour la détection
      if (
        pkJumpSuspect &&
        !pkJumpGuardActiveRef.current &&
        jumpRefPk != null
      ) {
        pkJumpGuardActiveRef.current = true;
        pkJumpGuardBasePkRef.current = jumpRefPk;
        pkJumpGuardBaseTsRef.current = sampleTs;

        // 📌 enrichissement log : tout le contexte utile au diagnostic
        const dtSecSinceLast =
          jumpRefTs > 0 ? Math.max(0, (sampleTs - jumpRefTs) / 1000) : null;

        const maxDeltaKmSinceLast =
          dtSecSinceLast != null
            ? GPS_JUMP_BASE_TOLERANCE_KM + speedKmPerSec * dtSecSinceLast
            : null;

        const dPkSinceLast =
          pk != null && jumpRefPk != null ? Math.abs(pk - jumpRefPk) : null;

        logTestEvent("gps:pk-jump-guard:enter", {
          // --- brut GPS / projection ---
          lat: typeof (detail as any).lat === "number" ? (detail as any).lat : null,
          lon: typeof (detail as any).lon === "number" ? (detail as any).lon : null,
          accuracyM: typeof (detail as any).accuracy === "number" ? (detail as any).accuracy : null,
          distanceRibbonM:
            typeof (detail as any).distance_m === "number" ? (detail as any).distance_m : null,
          s_km: typeof (detail as any).s_km === "number" ? (detail as any).s_km : null,

          // --- timestamps / fraîcheur ---
          sampleTs,
          nowTs,
          ageSec,
          isStale,

          // --- PK ---
          pkRaw: pkRaw ?? null,
          pkCandidate: pk, // PK qui a déclenché le suspect
          pkLastCoherent: lastCoherentPk,
          pkLastAccepted: lastAcceptedPkFromDecision,
          jumpRefPk,
          jumpRefSource,

          // --- calculs de détection ---
          dtSecSinceLast,
          dPkSinceLast,
          maxDeltaKmSinceLast,
          minElapsedSec: GPS_JUMP_MIN_ELAPSED_SEC,
          jumpRefTs,
          lastCoherentTs,
          lastAcceptedAtMs: lastAcceptedAtMsFromDecision,

          // --- contexte app ---
          onLine,
          hasGpsFix,
          referenceMode: referenceModeRef.current,
          autoScrollEnabled: autoScrollEnabledRef.current,

          // --- paramètres garde-fou ---
          baseToleranceKm: GPS_JUMP_BASE_TOLERANCE_KM,
          maxSpeedKmh: GPS_JUMP_MAX_SPEED_KMH,
        });
      }

      // Si le garde-fou est actif : on reste ORANGE tant qu’on n’a pas récupéré un PK cohérent
      if (pkJumpGuardActiveRef.current) {
        const basePk = pkJumpGuardBasePkRef.current;
        const baseTs = pkJumpGuardBaseTsRef.current;

        if (pk != null && basePk != null && baseTs > 0) {
          const dtSecFromBase = Math.max(0, (sampleTs - baseTs) / 1000);
          const recoverMaxDeltaKm =
            GPS_JUMP_BASE_TOLERANCE_KM + speedKmPerSec * dtSecFromBase;

          const dBase = Math.abs(pk - basePk);

          if (dBase <= recoverMaxDeltaKm) {
            // Sortie garde-fou : PK redevenu cohérent
            pkJumpGuardActiveRef.current = false;
            pkJumpGuardBasePkRef.current = null;
            pkJumpGuardBaseTsRef.current = 0;

            // ce PK redevient la nouvelle référence cohérente
            lastCoherentPkRef.current = pk;
            lastCoherentTsRef.current = sampleTs;

            logTestEvent("gps:pk-jump-guard:exit", {
              pkRaw: pkRaw ?? null,
              pkAccepted: pk,
              basePk,
              dtSecFromBase,
              recoverMaxDeltaKm,
              ageSec,
              onLine,
              hasGpsFix,
            });
          } else {
            // Toujours incohérent -> on ignore le PK
            // ✅ Log enrichi : tout ce qu'il faut pour diagnostiquer le "saut"
            const lcPk = lastCoherentPkRef.current;
            const lcTs = lastCoherentTsRef.current;
            const dtSecFromLastCoherent =
              lcTs > 0 ? Math.max(0, (sampleTs - lcTs) / 1000) : null;

            // Tolérance "théorique" par rapport au dernier PK cohérent (si dispo)
            const maxDeltaFromLastCoherentKm =
              dtSecFromLastCoherent != null
                ? GPS_JUMP_BASE_TOLERANCE_KM + speedKmPerSec * dtSecFromLastCoherent
                : null;

            const dPkFromLastCoherentKm =
              typeof pk === "number" &&
              Number.isFinite(pk) &&
              typeof lcPk === "number" &&
              Number.isFinite(lcPk)
                ? Math.abs(pk - lcPk)
                : null;

            logTestEvent("gps:pk-jump-guard:reject", {
              // valeurs brutes / utilisées
              pkRaw: pkRaw ?? null,
              pkRejected: typeof pk === "number" && Number.isFinite(pk) ? pk : null,

              // base du garde-fou
              basePk,
              baseTs,
              dtSecFromBase,
              recoverMaxDeltaKm,
              dBase,

              // dernière référence cohérente
              lastCoherentPk: typeof lcPk === "number" && Number.isFinite(lcPk) ? lcPk : null,
              lastCoherentTs: lcTs > 0 ? lcTs : null,
              dtSecFromLastCoherent,

              // comparaison “classique” (avant garde-fou) pour comprendre le déclenchement
              maxDeltaFromLastCoherentKm,
              dPkFromLastCoherentKm,
              jumpBaseToleranceKm: GPS_JUMP_BASE_TOLERANCE_KM,
              jumpMaxSpeedKmh: GPS_JUMP_MAX_SPEED_KMH,
              jumpMinElapsedSec: GPS_JUMP_MIN_ELAPSED_SEC,

              // contexte GPS
              sampleTs,
              nowTs,
              ageSec,
              onLine,
              hasGpsFix,
              isStale,
              gpsState: gpsStateRef.current,
              referenceMode: referenceModeRef.current,

              // contexte utile (si tu lis le log après coup)
              pkJumpSuspectNow: pkJumpSuspect,
              pkJumpGuardActive: pkJumpGuardActiveRef.current,
            });

            pk = null;
          }
        } else {
          // Pas de PK exploitable => on ignore
          pk = null;
        }
      }

      // Si on n’est PAS en garde-fou, et que tout est sain, on met à jour la référence cohérente
      if (
        !pkJumpGuardActiveRef.current &&
        hasGpsFix &&
        onLine &&
        !isStale &&
        pk != null
      ) {
        lastCoherentPkRef.current = pk;
        lastCoherentTsRef.current = sampleTs;
      }

      // ===== Vérif cohérence sens attendu (train) vs sens observé (GPS) =====
      const expectedDir = expectedDirRef.current;
      if (
        expectedDir &&
        hasGpsFix &&
        onLine &&
        !isStale &&
        pk != null &&
        !pkJumpGuardActiveRef.current
      ) {
        // ⚠️ CORRIGÉ le 14/08 — sens observé mesuré sur `s_km`, PAS sur le PK.
        // Le PK RÉSEAU n'est pas monotone le long d'un parcours : pour un train
        // montant, RFN 467→471 et LFP 0.8→44.4 CROISSENT, puis ADIF 752→621
        // DÉCROÎT. Comparer des PK produisait donc de faux désaccords sur toute
        // la partie française — 29 relevés sur le 9709 du 14/08, tous entre les
        // PK 0-50 (LFP) et 460-480 (RFN), alors que le sens déclaré était JUSTE
        // et que le moteur de position, lui, acceptait 95,2 % des points.
        // `s_km` est la coordonnée monotone du ruban : c'est déjà ce que
        // `gpsPkEngine` utilise pour son propre contrôle de sens.
        const sKmNow = (detail as any)?.s_km;
        const useSkm = typeof sKmNow === "number" && Number.isFinite(sKmNow);
        const currentDirCoord = useSkm ? sKmNow : pk;
        const prevPk = dirLastPkRef.current;

        if (typeof prevPk === "number" && Number.isFinite(prevPk)) {
          const dPk = currentDirCoord - prevPk;

          // ignore micro-variations / immobilité
          if (Math.abs(dPk) >= DIR_MIN_DELTA_KM) {
            const observedDir: "UP" | "DOWN" = dPk > 0 ? "UP" : "DOWN";

            // fenêtre glissante
            const w = dirWindowRef.current;
            if (w.startTs <= 0) {
              w.startTs = nowTs;
              w.sample = 0;
              w.mismatch = 0;
            }
            if (nowTs - w.startTs > DIR_WINDOW_MS) {
              w.startTs = nowTs;
              w.sample = 0;
              w.mismatch = 0;
            }

            w.sample += 1;
            if (observedDir !== expectedDir) w.mismatch += 1;

            const ratio = w.sample > 0 ? w.mismatch / w.sample : 0;

            // alerte si incohérence persistante (anti-spam)
            if (
              w.sample >= DIR_MIN_SAMPLES &&
              ratio >= DIR_MISMATCH_MIN_RATIO &&
              nowTs - dirLastMismatchEmitAtRef.current >= DIR_MISMATCH_COOLDOWN_MS
            ) {
              dirLastMismatchEmitAtRef.current = nowTs;

              logTestEvent("direction:mismatch", {
                train: expectedDirTrainRef.current,
                expectedDir,
                observedDir,
                sampleCount: w.sample,
                mismatchCount: w.mismatch,
                mismatchRatio: ratio,
                source: expectedDirSourceRef.current,
                pk,
                prevPk,
              });

              // event UI (TitleBar pourra afficher une invite "confirmer le sens")
              window.dispatchEvent(
                new CustomEvent("lim:direction-mismatch", {
                  detail: {
                    train: expectedDirTrainRef.current,
                    expectedDir,
                    observedDir,
                    sampleCount: w.sample,
                    mismatchCount: w.mismatch,
                    mismatchRatio: ratio,
                    hint: "Vérifier le sens (flèche) dans la TitleBar",
                  },
                })
              );
            }

            // Référence de sens : on mémorise la MÊME coordonnée que celle
            // comparée (s_km si disponible), sinon on mélangerait les unités.
            dirLastPkRef.current = currentDirCoord;
          }
        } else {
          // première référence direction
          dirLastPkRef.current = currentDirCoord;
        }
      }

      const distRibbonM =

        typeof (detail as any).distance_m === "number"
          ? (detail as any).distance_m
          : null;

      const accuracyM =
        typeof (detail as any).accuracy === "number" &&
        Number.isFinite((detail as any).accuracy)
          ? (detail as any).accuracy
          : null;

      const hasAcceptableAccuracy =
        accuracyM == null || accuracyM <= GPS_MAX_ACCURACY_M;

      // --- Détection "PK figé" ---
      if (typeof pk === "number" && Number.isFinite(pk)) {
        const prevPk = lastPkRef.current;
        if (typeof prevPk === "number" && Number.isFinite(prevPk)) {
          const dPk = Math.abs(pk - prevPk);
          if (dPk >= GPS_FREEZE_PK_DELTA_KM) {
            lastPkChangeAtRef.current = nowTs;
            lastPkRef.current = pk;
            // Le PK rebouge : on réarme l'évaluation ARRÊT pour le prochain figeage.
            freezeArretEvaluatedRef.current = false;
          }
        } else {
          lastPkRef.current = pk;
          lastPkChangeAtRef.current = nowTs;
          freezeArretEvaluatedRef.current = false;
        }
      }

      // --- Détection "lat/lon figé" = immobilité RÉELLE du train (#20) ---
      // Sert à distinguer un vrai arrêt (lat/lon figés) d'un "PK coincé train roulant"
      // (lat/lon qui bougent mais PK bloqué) : seul le 1er cas doit rester vert.
      {
        const curLat =
          typeof (detail as any).lat === "number" && Number.isFinite((detail as any).lat)
            ? ((detail as any).lat as number)
            : null;
        const curLon =
          typeof (detail as any).lon === "number" && Number.isFinite((detail as any).lon)
            ? ((detail as any).lon as number)
            : null;
        if (curLat != null && curLon != null) {
          // Historique court pour évaluer l'approche (vitesse + précision) avant un éventuel gel.
          recentFixesRef.current.push({ ms: nowTs, lat: curLat, lon: curLon, acc: accuracyM });
          const histCutoff = nowTs - 16000;
          while (recentFixesRef.current.length && recentFixesRef.current[0].ms < histCutoff) {
            recentFixesRef.current.shift();
          }
          const pLat = lastLatRef.current;
          const pLon = lastLonRef.current;
          if (pLat != null && pLon != null) {
            const dLatM = (curLat - pLat) * 111320;
            const dLonM = (curLon - pLon) * 111320 * Math.cos((pLat * Math.PI) / 180);
            const movedM = Math.hypot(dLatM, dLonM);
            if (movedM >= GPS_LATLON_MOVE_M) {
              lastLatLonChangeAtRef.current = nowTs;
              lastLatRef.current = curLat;
              lastLonRef.current = curLon;
              // Le train bouge réellement -> on réarme l'évaluation d'arrêt GPS.
              gpsArretEvaluatedRef.current = false;
              gpsArretDwellSinceRef.current = null;
            }
          } else {
            lastLatRef.current = curLat;
            lastLonRef.current = curLon;
            lastLatLonChangeAtRef.current = nowTs;
          }
        }
      }

      // 20/11 — évaluation du FLUX (cf. gpsFluxRef) et journal des bascules en zone tunnel.
      // Placée APRÈS la mise à jour lat/lon : le critère « en mouvement » lit lastLatLonChangeAtRef.
      {
        const fluxFixes = recentFixesRef.current;
        const fluxCadence = fluxFixes.length >= GPS_FLUX_MIN_FIXES;
        const fluxPrecise =
          fluxCadence &&
          fluxFixes.every((f) => typeof f.acc === "number" && f.acc <= GPS_FLUX_MAX_ACC_M);
        gpsFluxRef.current = { cadence: fluxCadence, precise: fluxPrecise, atMs: nowTs };
        const zoneStrict = tunnelZoneAtStrict(lastGpsSKmRef.current);
        const overrideZone = zoneStrict != null && gpsFluxPrecise(nowTs) ? zoneStrict.id : null;
        if (overrideZone !== tunnelFluxOverrideRef.current) {
          logTestEvent("gps:tunnel-zone:flux", {
            zone: overrideZone ?? tunnelFluxOverrideRef.current,
            live: overrideZone != null,
            sKm: lastGpsSKmRef.current,
            pk: typeof pk === "number" ? pk : null,
            accuracyM,
            fixes: fluxFixes.length,
            precise: fluxPrecise,
            movedAgoMs: lastLatLonChangeAtRef.current > 0 ? nowTs - lastLatLonChangeAtRef.current : null,
          });
          tunnelFluxOverrideRef.current = overrideZone;
        }
      }

      const pkFreezeElapsedMs =
        hasGpsFix &&
        onLine &&
        typeof pk === "number" &&
        Number.isFinite(pk) &&
        lastPkChangeAtRef.current > 0
          ? nowTs - lastPkChangeAtRef.current
          : 0;

      // PK figé : ORANGE à 10s, puis RED à 30s total
      const pkFrozenOrange = pkFreezeElapsedMs >= GPS_FREEZE_WINDOW_MS;
      const pkFrozenRed = pkFreezeElapsedMs >= GPS_FREEZE_TO_RED_MS;

      const hasUsablePk =
        typeof pk === "number" && Number.isFinite(pk);

      const reasonCodes: string[] = [];
      if (!hasGpsFix) reasonCodes.push("no_fix");
      if (hasGpsFix && !onLine) reasonCodes.push("off_line");
      if (hasGpsFix && onLine && isStale) reasonCodes.push("stale_fix");
      if (hasGpsFix && onLine && !isStale && !hasUsablePk) {
        reasonCodes.push("no_usable_pk");
      }
      if (hasGpsFix && onLine && !isStale && !hasAcceptableAccuracy) {
        reasonCodes.push("poor_accuracy");
      }
      if (pkJumpGuardActiveRef.current) reasonCodes.push("pk_jump_guard");
      if (pkFrozenRed) reasonCodes.push("pk_frozen_red");
      else if (pkFrozenOrange) reasonCodes.push("pk_frozen_orange");

      // ✅ on mémorise l'état précédent pour détecter "entrée en RED"
      const prevGpsState = gpsStateRef.current;

      // PK incohérent (garde-fou) => on force ORANGE (et PAS RED)
      // Objectif : éviter le rouge à chaque tunnel ; on garde le GPS "présent mais douteux"
      const pkIncoherentNow = pkJumpSuspect || pkJumpGuardActiveRef.current;
      if (pkIncoherentNow) {
        if (!reasonCodes.includes("pk_incoherent")) {
          reasonCodes.push("pk_incoherent");
        }
      }

      // --- Arrêt (#20) : immobilité réelle (lat/lon figés) + bon GPS ---
      // Un PK figé ne doit PAS dégrader si le train est juste à l'arrêt sous bon GPS.
      const latLonFreezeElapsedMs =
        hasGpsFix && lastLatLonChangeAtRef.current > 0
          ? nowTs - lastLatLonChangeAtRef.current
          : 0;
      const latLonFrozen = latLonFreezeElapsedMs >= GPS_STOP_CONFIRM_MS;
      const gpsQualityGood =
        hasGpsFix && onLine && !isStale && hasUsablePk && hasAcceptableAccuracy && !pkIncoherentNow;
      const accGoodForStop = accuracyM != null && accuracyM <= GPS_ARRET_MAX_ACCURACY_M;
      // 20/11 — une position isolée après un silence (fantôme iPad) ne vaut pas un arrêt : cadence exigée.
      const isStop = gpsQualityGood && accGoodForStop && latLonFrozen && gpsFluxCadence(nowTs);
      if (isStop && !reasonCodes.includes("arret_stop")) reasonCodes.push("arret_stop");
      if (gpsQualityGood && accGoodForStop && latLonFrozen && !isStop && !reasonCodes.includes("arret_isole")) {
        reasonCodes.push("arret_isole"); // 20/11 — aurait été « arrêt » sans la règle du flux
      }

      let nextState: "RED" | "ORANGE" | "GREEN" = "RED";

      if (!hasGpsFix) {
        nextState = "RED";
      } else if (pkFrozenRed && !isStop) {
        // GPS figé trop longtemps => RED (sauf arrêt confirmé sous bon GPS)
        nextState = "RED";
      } else if (
        pkIncoherentNow ||
        !onLine ||
        isStale ||
        (pkFrozenOrange && !isStop) ||
        !hasUsablePk ||
        !hasAcceptableAccuracy
      ) {
        // GPS présent mais non pleinement exploitable => ORANGE
        nextState = "ORANGE";
      } else {
        nextState = "GREEN";
      }

      // ✅ ARRÊT figé-rouge : level-triggered (pas edge-triggered).
      // On NE dépend PLUS de prevGpsState !== "RED" : sur iPad le watchdog
      // (setInterval 1s) peut basculer gpsStateRef en RED avant le prochain
      // gps:position, ce qui "volait" l'edge et empêchait l'activation ARRÊT.
      // Désormais on déclenche dès que le PK est figé-rouge, une seule fois
      // par épisode (freezeArretEvaluatedRef), tant qu'aucun ARRÊT n'est actif.
      const enteredRedFromFreeze =
        pkFrozenRed === true &&
        !isStop &&
        stationArretRef.current === null &&
        freezeArretEvaluatedRef.current === false;

      // ✅ utile pour log : entrée ORANGE provoquée par PK incohérent
      const enteredOrangeFromPkIncoherent =
        prevGpsState !== "ORANGE" && nextState === "ORANGE" && pkIncoherentNow === true;


      const emitGpsStateToTitleBar = (forced: boolean) => {
        // throttle léger pour éviter le spam si watchPosition "mitraille"
        const now = nowTs;

        const pkFinite =
          typeof pk === "number" && Number.isFinite(pk) ? pk : null;

        // Garde-fou tunnel : ne pas émettre GREEN ni PK en zone tunnel
        // (empêche le flash PK parasite sur un retour GPS fugitif en souterrain)
        const inTunnelNow = inTunnelStrictNow(nowTs);   // 01/10 — bornes strictes ; 20/11 — effacée par un flux précis

        // On n'affiche un PK que si GREEN ET hors tunnel
        const pkForUi = nextState === "GREEN" && !inTunnelNow ? pkFinite : null;

        const lastEmitAt = lastGpsStateEmitAtRef.current;
        const lastEmitPk = lastGpsStateEmitPkRef.current;

        const pkChanged =
          pkForUi != null &&
          (lastEmitPk == null || Math.abs(pkForUi - lastEmitPk) >= 0.05); // seuil ~50m

        const timeOk = now - lastEmitAt >= GPS_STATE_EMIT_MIN_INTERVAL_MS;

        // forced = changement d'état, sinon seulement si PK change ou throttle OK
        if (!forced && !pkChanged && !timeOk) return;

        lastGpsStateEmitAtRef.current = now;
        lastGpsStateEmitPkRef.current = pkForUi;

        // Mode ARRÊT : émettre "ARRET" dès qu'un arrêt GPS est armé (isStop vert ou freeze rouge)
        // En tunnel : forcer ORANGE (même si le GPS dit GREEN) pour éviter un flash vert parasite
        const emitState =
          stationArretRef.current != null ? "ARRET"
          : inTunnelNow && nextState === "GREEN" ? "ORANGE"
          : nextState;

        window.dispatchEvent(
          new CustomEvent("lim:gps-state", {
            detail: {
              state: emitState,
              reasonCodes,
              pk: pkForUi,
              pkRaw: pkRaw ?? null,
              hasFix: hasGpsFix,
              onLine,
              isStale,
              ageSec,
            },
          })
        );
      };

      // En mode ARRÊT gare : pas de RED. En zone tunnel : pas de GREEN.
      const effectiveNextState =
        stationArretRef.current != null && nextState === "RED" ? "GREEN"
        : inTunnelStrictNow(nowTs) && nextState === "GREEN" ? "ORANGE"   // 08/11 — strict (= pastille) ; 20/11 — sauf flux précis
        : nextState;

      if (gpsStateRef.current !== effectiveNextState) {
        const prevState = gpsStateRef.current;
        gpsStateRef.current = effectiveNextState;

        // 🔊 Source de vérité GPS (FT) -> TitleBar (FORCÉ si changement d'état)
        emitGpsStateToTitleBar(true);

        logTestEvent("gps:state-change", {
          prevState,
          nextState,
          reasonCodes,
          ageSec,
          distRibbonM,
          accuracyM,
          pk: typeof pk === "number" && Number.isFinite(pk) ? pk : null,
          onLine,

          // ✅ paramètres utiles pour interpréter le state
          gpsFreshSec: GPS_FRESH_SEC,
          gpsFreezeWindowMs: GPS_FREEZE_WINDOW_MS,
          gpsFreezeToRedMs: GPS_FREEZE_TO_RED_MS,
          gpsFreezePkDeltaKm: GPS_FREEZE_PK_DELTA_KM,
          orangeTimeoutMs: ORANGE_TIMEOUT_MS,
          stationProxKm: STATION_PROX_KM,
        });

        // ✅ log dédié : entrée en ORANGE provoquée par PK incohérent
        if (enteredOrangeFromPkIncoherent) {
          logTestEvent("gps:orange:pk-incoherent", {
            pkRaw: pkRaw ?? null,
            pkUsed: typeof pk === "number" && Number.isFinite(pk) ? pk : null,
            pkJumpSuspect,
            pkJumpGuardActive: pkJumpGuardActiveRef.current,

            lastCoherentPk:
              typeof lastCoherentPkRef.current === "number" &&
              Number.isFinite(lastCoherentPkRef.current)
                ? lastCoherentPkRef.current
                : null,
            lastCoherentTs: lastCoherentTsRef.current > 0 ? lastCoherentTsRef.current : null,

            sampleTs,
            nowTs,
            ageSec,
            onLine,
            hasGpsFix,
            isStale,

            prevGpsState,
            nextState,
            reasonCodes,
          });
        }
      }
      // 🔄 Même si l'état ne change pas, on met à jour le PK affiché en TitleBar quand on est GREEN
      if (nextState === "GREEN") {
        emitGpsStateToTitleBar(false);
      }

      const isHealthy = nextState === "GREEN";

      // On met à jour l'état "GPS OK" (conservé pour les logs / debug)
      gpsHealthyRef.current = isHealthy;

      // --- Mode de référence (HORAIRE / GPS) ---
      // Règle centrale :
      // - GREEN  => GPS autorisé uniquement si l'autoscroll est engagé
      // - ORANGE => HORAIRE obligatoire
      // - RED    => HORAIRE obligatoire
      // Le GPS passif sert à l'indicateur TitleBar, pas au déplacement de la FT avant Play.
      const stateForMode = gpsStateRef.current;
      const gpsModeAllowed = autoScrollEnabledRef.current;
      // Garde-fou tunnel : bloquer le GPS tant que le dernier s_km connu est dans une zone tunnel
      // 08/11 — bornes STRICTES pour le MODE (décision du 01/10) ; la marge de 150 m reste aux garde-fous.
      const inTunnelZone = inTunnelStrictNow(nowTs); // 20/11 — un flux précis rend le mode GPS même en zone tunnel
      const nextMode: ReferenceMode =
        stateForMode === "GREEN" && gpsModeAllowed && !inTunnelZone ? "GPS" : "HORAIRE";
      const currentMode = referenceModeRef.current;

      // On n'utilise plus l'hystérésis ORANGE : si un timer traîne, on le coupe.
      if (orangeTimeoutRef.current !== null) {
        const startedAt = orangeTimeoutStartedAtRef.current;
        const now = Date.now();

        const elapsedMs =
          typeof startedAt === "number" ? Math.max(0, now - startedAt) : null;

        window.clearTimeout(orangeTimeoutRef.current);
        orangeTimeoutRef.current = null;
        orangeTimeoutStartedAtRef.current = null;

        logTestEvent("gps:orange-hysteresis-abort", {
          reason: "rule_changed_no_hysteresis",
          state: stateForMode,
          elapsedMs,
          orangeTimeoutMs: ORANGE_TIMEOUT_MS,
          mode: currentMode,
        });
      }

      logTestEvent("gps:mode-check", {
        gpsState: stateForMode,
        gpsModeAllowed,
        autoScrollEnabled: autoScrollEnabledRef.current,
        referenceModeState: referenceMode,
        referenceModeRef: currentMode,
        nextMode,
      });

      if (currentMode !== nextMode) {
        const modeReason =
          stateForMode === "GREEN" && !gpsModeAllowed
            ? "gps_green_autoscroll_inactive"
            : stateForMode === "GREEN"
            ? "gps_green"
            : stateForMode === "ORANGE"
            ? "gps_orange_forces_horaire"
            : pkIncoherentNow
            ? "gps_red_pk_incoherent"
            : pkFrozenRed
            ? "gps_red_pk_frozen"
            : !hasGpsFix
            ? "gps_red_no_fix"
            : !onLine
            ? "gps_red_off_line"
            : isStale
            ? "gps_red_stale_fix"
            : "gps_red_other";

        console.log("[FT][gps] GPS", stateForMode, "-> mode", nextMode);

        logTestEvent("gps:mode-change", {
          prevMode: currentMode,
          nextMode,
          reason: modeReason,
          state: stateForMode,
          gpsModeAllowed,
          autoScrollEnabled: autoScrollEnabledRef.current,
          reasonCodes,
          hasGpsFix,
          onLine,
          isStale,
          ageSec,
          pkRaw: pkRaw ?? null,
          pkUsed: typeof pk === "number" && Number.isFinite(pk) ? pk : null,
          pkJumpGuardActive: pkJumpGuardActiveRef.current,
          gpsFreshSec: GPS_FRESH_SEC,
          gpsFreezeWindowMs: GPS_FREEZE_WINDOW_MS,
          gpsFreezeToRedMs: GPS_FREEZE_TO_RED_MS,
          gpsFreezePkDeltaKm: GPS_FREEZE_PK_DELTA_KM,
          orangeTimeoutMs: ORANGE_TIMEOUT_MS,
        });

        // Synchro immédiate du ref pour les events suivants
        referenceModeRef.current = nextMode;
        setReferenceMode(nextMode);
      }


      // ✅ CAS SPÉCIAL ARRÊT EN GARE :
      // Si on ENTRE en RED suite à PK figé >= 30s, et si le PK figé est proche d'une gare commerciale,
      // alors on passe automatiquement en Standby horaire avec cette gare sélectionnée.
      if (enteredRedFromFreeze && typeof pk === "number" && Number.isFinite(pk)) {
        // On marque l'épisode comme évalué : une seule évaluation ARRÊT
        // par figeage (réarmé quand le PK rebouge).
        freezeArretEvaluatedRef.current = true;

        // ✅ Log "entrée en RED depuis freeze" (avant décision proximité gare)
        logTestEvent("gps:freeze-red:entered", {
          pk,
          pkFreezeElapsedMs,
          lastPkChangeAt: lastPkChangeAtRef.current,
          stationProxKm: STATION_PROX_KM,
          prevGpsState,
          nextState,
          ageSec,
          hasGpsFix,
          onLine,
          reasonCodes,
        });

        console.log("[FT][gps] ENTER RED (freeze)", {
          pk,
          pkFreezeElapsedMs,
          lastPkChangeAt: lastPkChangeAtRef.current,
          stationProxKm: STATION_PROX_KM,
          prevGpsState,
          nextState,
          ageSec,
          hasGpsFix,
          onLine,
          reasonCodes,
        });

        const nearest = findNearestCommercialStopRowIndex(pk, STATION_PROX_KM);

        if (nearest) {
          const { rowIndex, deltaKm } = nearest;

          const currentSKm =
            typeof (detail as any).s_km === "number" &&
            Number.isFinite((detail as any).s_km)
              ? ((detail as any).s_km as number)
              : null;

          const canUseGpsArret =
            accuracyM != null &&
            accuracyM <= GPS_ARRET_MAX_ACCURACY_M &&
            currentSKm != null &&
            !tunnelZoneAt(currentSKm);

          if (canUseGpsArret) {
            // ✅ Mode ARRÊT GPS : on reste en GPS vert, pas de standby horaire
            const deptThreshKm = Math.max(0.075, (4 * accuracyM!) / 1000);
            stationArretRef.current = {
              kind: "station",
              frozenSKm: currentSKm!,
              frozenRowIndex: rowIndex,
              frozenAccuracy: accuracyM!,
              departureThresholdKm: deptThreshKm,
              firstMovementTime: null,
              prevSKm: currentSKm!,
              consecutiveSteps: 0,
            };
            window.dispatchEvent(
              new CustomEvent("lim:station-arret", {
                detail: { active: true, source: "gps" },
              })
            );
            logTestEvent("gps:freeze-red:station-arret", {
              rowIndex,
              deltaKm,
              pk,
              currentSKm,
              accuracyM,
              deptThreshKm,
            });
          } else if (
            // ⛔ Garde-fous avant de poser un standby "gare" (bug log 9705 du 2026-07-20) :
            //  (a) ZONE TUNNEL — le chemin gps:arret est protégé par tunnelZoneAt, PAS celui-ci :
            //      d'où le faux arrêt posé dans T31 juste après le départ de Figueres.
            //  (b) GARE DÉJÀ QUITTÉE — on venait de confirmer le départ de cette même gare.
            (currentSKm != null && !!tunnelZoneAt(currentSKm)) ||
            (lastDepartedRowRef.current === rowIndex &&
              (currentSKm == null ||
                lastDepartedSKmRef.current == null ||
                Math.abs(currentSKm - lastDepartedSKmRef.current) < STANDBY_REARM_MIN_KM))
          ) {
            logTestEvent("gps:freeze-red:station-standby-blocked", {
              rowIndex,
              deltaKm,
              pk,
              currentSKm,
              accuracyM,
              reason:
                currentSKm != null && !!tunnelZoneAt(currentSKm)
                  ? "tunnel_zone"
                  : "station_already_departed",
              lastDepartedRow: lastDepartedRowRef.current,
              lastDepartedSKm: lastDepartedSKmRef.current,
            });
          } else {
            // Fallback : standby horaire classique (gare souterraine ou GPS dégradé)
            const autoStandbyEntry = rawEntries[rowIndex] as any;
            const autoStandbyHora = resolveHoraForRowIndex(rowIndex);
            logTestEvent("ft:standby:auto:debug", {
              rowIndex,
              pk,
              deltaKm,
              selectedRowIndexBefore: selectedRowIndex,
              activeRowIndexBefore: activeRowIndex,
              recalibrateFromRowBefore: recalibrateFromRowRef.current,
              standbyLockedRowBefore: standbyLockedRowRef.current,
              horaResolved: autoStandbyHora || null,
              rowPk: autoStandbyEntry?.pk ?? null,
              rowPkAdif: autoStandbyEntry?.pk_adif ?? null,
              rowPkLfp: autoStandbyEntry?.pk_lfp ?? null,
              rowPkRfn: autoStandbyEntry?.pk_rfn ?? null,
              rowNetwork: autoStandbyEntry?.network ?? null,
              dependencia: autoStandbyEntry?.dependencia ?? null,
              accuracyM,
              canUseGpsArret,
            });
            logTestEvent("gps:freeze-red:station-standby", {
              rowIndex,
              deltaKm,
              pk,
              state: gpsStateRef.current,
              reason: canUseGpsArret ? "s_km_null" : "accuracy_too_poor_or_missing",
              accuracyM,
              stationProxKm: STATION_PROX_KM,
            });
            setSelectedRowIndex(rowIndex);
            recalibrateFromRowRef.current = rowIndex;
            standbyLockedRowRef.current = rowIndex;
            setActiveRowIndex(rowIndex);
            const stationPkForEvent = autoStandbyEntry?.pk != null ? Number(autoStandbyEntry.pk) : undefined;
            window.dispatchEvent(
              new CustomEvent("ft:auto-scroll-change", {
                detail: { enabled: true, standby: true, origine: "auto", pk: stationPkForEvent },
              })
            );
            window.dispatchEvent(
              new CustomEvent("lim:station-arret", {
                detail: { active: true, source: "horaire" },
              })
            );
            // Mémorise que CE standby est automatique -> il pourra se relâcher seul (filet #3).
            autoStandbyFromFreezeRef.current =
              currentSKm != null ? { rowIndex, sKm: currentSKm } : null;
          }
        } else {
          // Pas de gare commerciale proche => on ne fait rien (comportement normal)
          logTestEvent("gps:freeze-red:station-standby-skip", {
            pk,
            reason: "no_near_commercial_stop",
            stationProxKm: STATION_PROX_KM,
          });
        }
      }

      // 🔓 FILET DE SÉCURITÉ (bug log 9705) : un standby posé AUTOMATIQUEMENT par le chemin
      // freeze-red ne doit jamais rester bloqué. Dès que le GPS redevient exploitable ET que le
      // train a réellement bougé, on le relâche (même chemin qu'une reprise manuelle).
      {
        const stuck = autoStandbyFromFreezeRef.current;
        if (stuck) {
          const sKmNow =
            typeof (detail as any).s_km === "number" && Number.isFinite((detail as any).s_km)
              ? ((detail as any).s_km as number)
              : null;
          const movedKm = sKmNow != null ? Math.abs(sKmNow - stuck.sKm) : 0;
          if (
            sKmNow != null &&
            accuracyM != null &&
            accuracyM <= GPS_ARRET_MAX_ACCURACY_M &&
            movedKm >= GPS_ARRET_REARM_MIN_KM
          ) {
            autoStandbyFromFreezeRef.current = null;
            logTestEvent("gps:freeze-red:standby-auto-release", {
              rowIndex: stuck.rowIndex,
              fromSKm: stuck.sKm,
              currentSKm: sKmNow,
              movedKm,
              accuracyM,
            });
            window.dispatchEvent(
              new CustomEvent("ft:auto-scroll-change", {
                detail: { enabled: true, standby: false, source: "auto-release-freeze-standby" },
              })
            );
          }
        }
      }

      // ✅ NOUVEAU (#20) : armer un arrêt sur immobilité confirmée + bon GPS, SANS passer par RED.
      // (Le cas dégradé tunnel / gare souterraine reste géré par enteredRedFromFreeze ci-dessus.)
      if (
        isStop &&
        stationArretRef.current === null &&
        gpsArretEvaluatedRef.current === false &&
        (gpsArretDwellSinceRef.current == null ||
          nowTs - gpsArretDwellSinceRef.current >= GPS_ARRET_DWELL_MS) &&
        typeof pk === "number" &&
        Number.isFinite(pk)
      ) {
        // une seule évaluation par épisode d'immobilité (réarmé quand le train rebouge) —
        // sauf après un rejet d'approche : seconde évaluation à l'échéance du dwell (10/10).
        gpsArretEvaluatedRef.current = true;
        const dwelled =
          gpsArretDwellSinceRef.current != null &&
          nowTs - gpsArretDwellSinceRef.current >= GPS_ARRET_DWELL_MS;

        const currentSKm =
          typeof (detail as any).s_km === "number" && Number.isFinite((detail as any).s_km)
            ? ((detail as any).s_km as number)
            : null;

        const tooCloseToLastArret =
          currentSKm != null &&
          lastArretSKmRef.current != null &&
          Math.abs(currentSKm - lastArretSKmRef.current) < GPS_ARRET_REARM_MIN_KM;

        // Couche 1 (#20) : ne valider l'arrêt que si l'APPROCHE (8 s avant le gel) montre une vraie
        // décélération (vitesse basse) ET une précision NON dégradée. Sinon = entrée de tunnel
        // (gel d'une bonne position alors qu'on roule à vitesse réduite), pas un arrêt.
        const onsetMs = lastLatLonChangeAtRef.current;
        const approach = recentFixesRef.current.filter(
          (f) => f.ms >= onsetMs - 8000 && f.ms <= onsetMs
        );
        let approachSpeedKmh: number | null = null;
        let approachAccMax: number | null = null;
        if (approach.length >= 2) {
          const a0 = approach[0];
          const a1 = approach[approach.length - 1];
          const dLatM = (a1.lat - a0.lat) * 111320;
          const dLonM = (a1.lon - a0.lon) * 111320 * Math.cos((a0.lat * Math.PI) / 180);
          const dtS = (a1.ms - a0.ms) / 1000;
          if (dtS > 0) approachSpeedKmh = (Math.hypot(dLatM, dLonM) / dtS) * 3.6;
          const accs = approach
            .map((f) => f.acc)
            .filter((x): x is number => typeof x === "number");
          approachAccMax = accs.length ? Math.max(...accs) : null;
        }
        const approachOk =
          approachSpeedKmh != null &&
          approachSpeedKmh <= GPS_STOP_DECEL_MAX_KMH &&
          approachAccMax != null &&
          approachAccMax <= GPS_STOP_APPROACH_ACC_MAX_M;

        // Garde-fou DÉTERMINISTE (#24) : si on est dans une zone TUNNEL connue, on N'ARME JAMAIS
        // d'arrêt (en tunnel le GPS peut figer une "bonne" position = case 3, qui trompait l'approche).
        const tunZone = tunnelZoneAt(currentSKm);

        // 30/09 — EXCEPTION ETROITE, dans la MARGE seulement. `tunnelZoneAt` ajoute
        // 150 m de chaque cote du tunnel. Le 30/09 (9714), arret de 4 min 45 a 128 m
        // de la SORTIE de T26, cabine dehors : fixes frais (ageSec 0) a 3-4 m pendant
        // tout l'arret, et pourtant rejete. Le gel « bonne position » du cas 3, lui,
        // est un fix PERIME (stale_fix, ageSec ~30 s dans T26 le meme jour) ou une
        // precision degradee (284 m a 18:43:35). On ne leve donc le veto que si :
        //   - on est dans la marge, PAS dans les bornes du tunnel (la, jamais) ;
        //   - le fix courant est frais et precis ;
        //   - les 16 dernieres secondes montrent un FLUX de fixes precis (>= 8),
        //     ce qu'un tunnel ne produit pas (les fixes s'arretent ou perimen).
        const inTunnelMargin =
          tunZone != null &&
          currentSKm != null &&
          (currentSKm < tunZone.sKmMin || currentSKm > tunZone.sKmMax);
        const recentPrecise = recentFixesRef.current.filter(
          (f) => typeof f.acc === "number" && f.acc <= GPS_STOP_APPROACH_ACC_MAX_M
        );
        const fixesLive =
          !isStale &&
          typeof accuracyM === "number" &&
          accuracyM <= GPS_STOP_APPROACH_ACC_MAX_M &&
          recentPrecise.length >= 8 &&
          recentPrecise.length === recentFixesRef.current.length;
        // 20/11 — le FLUX (gpsFluxPrecise) ne lève PAS ce veto : voir l'en-tête de gpsFluxRef (39819 du 12/11).
        const tunnelVeto = currentSKm != null && tunZone != null && !(inTunnelMargin && fixesLive);

        if (tunZone && currentSKm != null && !tunnelVeto) {
          logTestEvent("gps:arret:tunnel-margin-override", {
            zone: tunZone.id,
            currentSKm,
            pk,
            accuracyM,
            ageSec,
            recentFixes: recentFixesRef.current.length,
          });
        }

        if (tunnelVeto) {
          logTestEvent("gps:arret:rejected-tunnel-zone", {
            zone: tunZone!.id,
            currentSKm,
            pk,
            inTunnelMargin,
            fixesLive,
          });
        } else if (currentSKm != null && tooCloseToLastArret) {
          // Garde-fou anti double-détection "au même endroit" : sortie lente de gare / micro-arrêts
          // sur aiguilles. On ne réarme pas tant qu'on n'est pas reparti d'au moins
          // GPS_ARRET_REARM_MIN_KM du dernier arrêt (s_km monotone, contrairement au PK).
          logTestEvent("gps:arret:rearm-blocked", {
            currentSKm,
            lastArretSKm: lastArretSKmRef.current,
            minKm: GPS_ARRET_REARM_MIN_KM,
          });
        } else if (currentSKm != null) {
          // Approche requise SAUF si on est proche d'une gare commerciale
          // (à une gare, l'arrêt est attendu même avec une approche rapide ;
          //  hors gare, le seuil d'approche protège contre les faux arrêts en entrée de tunnel)
          const nearest = findNearestCommercialStopRowIndex(pk, STATION_PROX_KM, {
            includeDepartureOnly: true,
          });
          // 10/10 — l'immobilité prolongée avec des fixes vivants vaut approche.
          const approachOkEff = approachOk || (dwelled && fixesLive);
          if (!approachOkEff && !nearest) {
            if (gpsArretDwellSinceRef.current == null) {
              // Premier rejet : on garde l'épisode ouvert et on reviendra à l'échéance.
              gpsArretDwellSinceRef.current = nowTs;
              gpsArretEvaluatedRef.current = false;
              logTestEvent("gps:arret:rejected-approach", {
                approachSpeedKmh,
                approachAccMax,
                maxKmh: GPS_STOP_DECEL_MAX_KMH,
                maxAccM: GPS_STOP_APPROACH_ACC_MAX_M,
                currentSKm,
                pk,
                reason: "no_nearby_station",
                reevaluateInMs: GPS_ARRET_DWELL_MS,
              });
            } else {
              // Échéance atteinte mais fixes pas vivants (gel type tunnel) : on abandonne.
              logTestEvent("gps:arret:rejected-dwell", { currentSKm, pk, fixesLive });
            }
          } else {
            if (!approachOk) {
              if (nearest) {
                logTestEvent("gps:arret:approach-warning-near-station", {
                  approachSpeedKmh,
                  approachAccMax,
                  currentSKm,
                  pk,
                  stationRow: nearest.rowIndex,
                  stationDeltaKm: nearest.deltaKm,
                });
              } else {
                // 11/10 — BUG (9710 du 11/10, arrêt de 7 min au pk 627,09 avant le souterrain
                // de Barcelone, jamais détecté) : ici on arrive aussi par le chemin « dwell »
                // (immobilité prolongée + fixes vivants) SANS gare proche, et `nearest!` était
                // déréférencé à null → TypeError, fin du handler, aucun arrêt armé, aucun log.
                logTestEvent("gps:arret:dwell-validated", {
                  approachSpeedKmh,
                  approachAccMax,
                  currentSKm,
                  pk,
                  accuracyM,
                  dwellMs: gpsArretDwellSinceRef.current != null ? nowTs - gpsArretDwellSinceRef.current : null,
                });
              }
            }
            lastArretSKmRef.current = currentSKm;
            const deptThreshKm = Math.max(0.075, (4 * (accuracyM ?? 0)) / 1000);
            const arretKind: "station" | "pleine-ligne" = nearest ? "station" : "pleine-ligne";

            stationArretRef.current = {
              kind: arretKind,
              frozenSKm: currentSKm,
              frozenRowIndex: nearest ? nearest.rowIndex : null,
              frozenAccuracy: accuracyM ?? 0,
              departureThresholdKm: deptThreshKm,
              firstMovementTime: null,
              prevSKm: currentSKm,
              consecutiveSteps: 0,
              stoppedAtMs: lastLatLonChangeAtRef.current > 0 ? lastLatLonChangeAtRef.current : nowTs,
            };

            window.dispatchEvent(
              new CustomEvent("lim:station-arret", {
                detail: { active: true, source: "gps", kind: arretKind },
              })
            );

            logTestEvent("gps:arret:armed", {
              kind: arretKind,
              rowIndex: nearest ? nearest.rowIndex : null,
              deltaKm: nearest ? nearest.deltaKm : null,
              pk,
              currentSKm,
              accuracyM,
              deptThreshKm,
              viaDwell: dwelled && !approachOk,
            });
          }
        }
      }

      // ✅ Monitoring départ en mode ARRÊT GPS
      if (stationArretRef.current != null) {
        const arret = stationArretRef.current;
        const currentSKm =
          typeof (detail as any).s_km === "number" &&
          Number.isFinite((detail as any).s_km)
            ? ((detail as any).s_km as number)
            : null;

        if (currentSKm != null) {
          // Valeur absolue : le départ peut être dans les deux sens
          // (s_km croît vers Perpignan, décroît vers Barcelone)
          const delta = Math.abs(currentSKm - arret.frozenSKm);

          if (delta > 0.010) {
            if (arret.firstMovementTime === null) {
              arret.firstMovementTime = nowTs;
              // Heure d'horloge VIRTUELLE (replay/démo) si dispo, sinon réelle, pour le recalage.
              {
                let clockMs = nowTs;
                try {
                  const iso =
                    (window as any).__limgptDemo?.nowIso?.() ??
                    (window as any).__limgptReplay?.nowIso?.() ??
                    null;
                  if (iso) {
                    const t = new Date(iso).getTime();
                    if (Number.isFinite(t)) clockMs = t;
                  }
                } catch {}
                arret.firstMovementClockMs = clockMs;
              }
              arret.prevSKm = currentSKm;
              arret.consecutiveSteps = 1;
              arret.lastStepTs = nowTs;
              logTestEvent("gps:arret:first-movement", {
                currentSKm,
                frozenSKm: arret.frozenSKm,
                delta,
              });
            } else if (Math.abs(currentSKm - arret.prevSKm) > 0.005) {
              const sinceLastStep = nowTs - (arret.lastStepTs ?? arret.firstMovementTime);
              if (sinceLastStep > GPS_ARRET_FIRST_MOVE_STALE_MS) {
                // Le « premier mouvement » precedent n'a pas ete suivi : c'etait une
                // oscillation. CE pas-ci est le vrai premier mouvement, on re-date.
                logTestEvent("gps:arret:first-movement-reset", {
                  staleFirstMovementTime: arret.firstMovementTime,
                  sinceLastStepMs: sinceLastStep,
                  currentSKm,
                  delta,
                });
                arret.firstMovementTime = nowTs;
                {
                  let clockMs = nowTs;
                  try {
                    const iso =
                      (window as any).__limgptDemo?.nowIso?.() ??
                      (window as any).__limgptReplay?.nowIso?.() ??
                      null;
                    if (iso) {
                      const t = new Date(iso).getTime();
                      if (Number.isFinite(t)) clockMs = t;
                    }
                  } catch {}
                  arret.firstMovementClockMs = clockMs;
                }
                arret.consecutiveSteps = 1;
              } else {
                arret.consecutiveSteps++;
              }
              arret.lastStepTs = nowTs;
              arret.prevSKm = currentSKm;

              if (
                arret.consecutiveSteps >= 3 &&
                delta >= arret.departureThresholdKm
              ) {
                // ✅ Départ confirmé
                logTestEvent("gps:arret:departure-confirmed", {
                  frozenSKm: arret.frozenSKm,
                  currentSKm,
                  delta,
                  firstMovementTime: arret.firstMovementTime,
                  confirmationLagMs: nowTs - arret.firstMovementTime!,
                  consecutiveSteps: arret.consecutiveSteps,
                  departureThresholdKm: arret.departureThresholdKm,
                });

                const frozenRowIndex = arret.frozenRowIndex;
                const firstMovementTime = arret.firstMovementTime!;
                const arretKind = arret.kind;
                // Mémorise la gare quittée : interdit d'y re-poser un standby auto trop tôt (log 9705).
                if (frozenRowIndex != null) {
                  lastDepartedRowRef.current = frozenRowIndex;
                  lastDepartedSKmRef.current = currentSKm;
                }
                stationArretRef.current = null;
                standbyLockedRowRef.current = null;
                if (frozenRowIndex != null) nextStopAnchorRowRef.current = frozenRowIndex;

                window.dispatchEvent(
                  new CustomEvent("lim:station-arret", {
                    detail: { active: false, source: "departure" },
                  })
                );

                // ⚠️ CORRIGÉ le 14/08 — lever AUSSI l'indicateur standby (🕑
                // orange clignotant de la TitleBar) ICI, au départ confirmé.
                // Avant, la levée n'était émise que par l'effet [referenceMode]
                // lors d'une TRANSITION vers GPS, avec verrou déjà null. Sur un
                // parcours GPS propre (39819 du 14/08), il n'y a AUCUNE
                // transition après le départ : l'indicateur restait orange tout
                // le trajet. (Les parcours à mode instable, eux, finissaient par
                // le lever « par hasard » à une oscillation — 27× sur le 9713.)
                inStandbyRef.current = false;   // départ confirmé : la position repart
                window.dispatchEvent(
                  new CustomEvent("lim:hourly-mode", {
                    detail: {
                      enabled: autoScrollEnabledRef.current,
                      standby: false,
                    },
                  })
                );
                logTestEvent("ft:standby:visual-clear", {
                  reason: "departure_confirmed",
                  autoScrollEnabled: autoScrollEnabledRef.current,
                });

                if (delta > GPS_ARRET_DEPARTURE_MAX_KM) {
                  // Couche 2 (#20) : reprise implausiblement loin du point figé => c'était un TUNNEL
                  // (perte GPS), pas un arrêt. On annule SANS recalage (filet de sécurité).
                  logTestEvent("gps:arret:departure-implausible", {
                    reason: "tunnel_not_stop",
                    delta,
                    frozenSKm: arret.frozenSKm,
                    currentSKm,
                    maxKm: GPS_ARRET_DEPARTURE_MAX_KM,
                  });
                } else if (arretKind === "station" && frozenRowIndex != null) {
                  // GARE : recalage du delta sur l'heure de réf, ancré sur l'heure d'HORLOGE
                  // du 1er mouvement (virtuelle en replay/démo, réelle en prod).
                  const departureClockMs = arret.firstMovementClockMs ?? firstMovementTime;
                  recalibrateAtTimeRef.current = new Date(departureClockMs);
                  recalibrateFromRowRef.current = frozenRowIndex;
                  setRecalibrateTrigger((prev) => prev + 1);
                  setForceRealignTrigger((prev) => prev + 1);
                  setActiveRowIndex(frozenRowIndex);
                  setSelectedRowIndex(null);
                  forceRealignOnResumeRef.current = true;
                } else {
                  // PLEINE LIGNE : aucune heure de référence -> pas de RECALAGE. Mais (10/10) la
                  // DURÉE de l'arrêt est une perte de temps certaine : on l'ajoute au delta, et
                  // la base horaire recule d'autant (les deux moteurs, via ft:delta:base-sync).
                  // Le 30/09 (Vilademuls, 4 min 45 d'arrêt), le delta est resté à +2 jusqu'à la
                  // ligne horaire suivante avant de sauter à +8.
                  const departureClockMs = arret.firstMovementClockMs ?? firstMovementTime;
                  const stoppedAtMs = arret.stoppedAtMs ?? null;
                  const stopSec =
                    stoppedAtMs != null
                      ? Math.max(0, Math.round((departureClockMs - stoppedAtMs) / 1000))
                      : 0;
                  const base = autoScrollBaseRef.current;
                  if (base && stopSec >= 10) {
                    const deltaSec = (base.deltaSec ?? 0) + stopSec;
                    const fixedDelay = Math.round(deltaSec / 60);
                    const realMinFloat = base.realMinFloat + stopSec / 60;
                    autoScrollBaseRef.current = {
                      ...base,
                      realMinInt: Math.floor(realMinFloat),
                      realMinFloat,
                      deltaSec,
                      fixedDelay,
                    };
                    window.dispatchEvent(
                      new CustomEvent("ft:delta:base-sync", {
                        detail: { firstHoraMin: base.firstHoraMin, realMinFloat },
                      })
                    );
                    const text =
                      fixedDelay === 0 ? "0 min" : fixedDelay > 0 ? `+ ${fixedDelay} min` : `- ${-fixedDelay} min`;
                    if (effectiveFtViewRef.current === "ES") {
                      window.dispatchEvent(
                        new CustomEvent("lim:schedule-delta", {
                          detail: { text, isLargeDelay: Math.abs(fixedDelay) >= 5, deltaSec },
                        })
                      );
                    }
                    logTestEvent("gps:arret:departure-delta-shift", {
                      stopSec,
                      deltaSecBefore: base.deltaSec ?? null,
                      deltaSecAfter: deltaSec,
                      fixedDelay,
                      frozenSKm: arret.frozenSKm,
                    });
                  } else {
                    logTestEvent("gps:arret:departure-no-recal", {
                      reason: "pleine-ligne",
                      frozenSKm: arret.frozenSKm,
                      stopSec,
                      hasBase: !!base,
                    });
                  }
                }
              }
            }
          }
        }
      }

      // --- Suite : projection PK -> ligne FT + recalage horaire (inchangé dans l'esprit) ---
      if (pk != null) {
        console.log(
  "[FT][gps] BEFORE findRowIndexFromPk: pk=",
  pk,
  " pkRaw=",
  pkRaw,
  " acceptedMode=",
  acceptedMode,
  " isRelock=",
  isRelock
);
        // 10/10 — placement par s_km quand le moteur a ACCEPTÉ le fix (continuité vérifiée) ;
        // sinon (saut rejeté, PK figé) on garde l'ancienne recherche par PK.
        const pkDecisionReason = (detail as any)?.pkDecision?.reason ?? null;
        const sKmForRows =
          (pkDecisionReason == null || pkDecisionReason === "accepted") &&
          typeof (detail as any)?.s_km === "number" &&
          Number.isFinite((detail as any).s_km)
            ? ((detail as any).s_km as number)
            : null;
        const idxFromS = sKmForRows != null ? findRowIndexFromS(sKmForRows) : null;
        const idx = idxFromS != null ? idxFromS : findRowIndexFromPk(pk);
        if (idx != null) {
          const entry = rawEntries[idx];
                    // ✅ Buffer index FT calculé (pour diagnostiquer un "idx bloqué")
          const w2 = window as any;
          if (!Array.isArray(w2.__ftGpsIdx)) w2.__ftGpsIdx = [];

          const last = w2.__ftGpsIdx[w2.__ftGpsIdx.length - 1];
          const now2 = Date.now();

          // On enregistre seulement si idx change, ou toutes les 2s max
          const shouldPush =
            !last ||
            last.idx !== idx ||
            now2 - (last.at ?? 0) >= 2000;

          if (shouldPush) {
            w2.__ftGpsIdx.push({
              at: now2,
              pk, // pk utilisé pour la recherche
              s_km: (detail as any)?.s_km ?? null, // coord continue dispo !
              idx,
              rowPk: (entry as any)?.pk ?? null,
              rowNet: (entry as any)?.network ?? null,
              rowPkLfp: (entry as any)?.pk_lfp ?? null,
              rowPkRfn: (entry as any)?.pk_rfn ?? null,
              rowPkAdif: (entry as any)?.pk_adif ?? null,
              dependencia: (entry as any)?.dependencia ?? null,
            });

            if (w2.__ftGpsIdx.length > 80) w2.__ftGpsIdx.splice(0, w2.__ftGpsIdx.length - 80);
          }
          console.log(
            "[FT][gps] pk≈",
            pk,
            " → ligne FT index=",
            idx,
            " pk=",
            entry?.pk,
            " dependencia=",
            entry?.dependencia
          );

          // 🧭 En mode GPS calé sur la ligne → la ligne active est pilotée par le PK
          const currentRefMode = referenceModeRef.current;

          if (hasGpsFix && onLine && currentRefMode === "GPS") {
            // ✅ Si un recalage MANUEL a placé la référence sur une ligne que le GPS n'a pas
            // encore atteinte (train physiquement avant le point de recalage), on ne laisse pas
            // le GPS écraser la ligne active calculée par l'horloge.
            // La protection se lève seule quand le GPS arrive à la ligne de recalage.
            const lastRecalForActiveRow = lastDeltaRecalageRef.current;
            let gpsActiveRowBlocked = false;
            if (lastRecalForActiveRow?.source === "MANUAL" && lastRecalForActiveRow?.rowIndex != null) {
              const recalTime = parseHoraToMinutes(resolveHoraForRowIndex(lastRecalForActiveRow.rowIndex));
              const gpsTime = parseHoraToMinutes(resolveHoraForRowIndex(idx));
              gpsActiveRowBlocked = recalTime != null && gpsTime != null && gpsTime < recalTime;
              if (gpsActiveRowBlocked) {
                logTestEvent("ft:gps:active-row-blocked-by-manual-recal", {
                  gpsIdx: idx,
                  recalRowIndex: lastRecalForActiveRow.rowIndex,
                  gpsTimeMin: gpsTime,
                  recalTimeMin: recalTime,
                });
              }
            }

            if (!gpsActiveRowBlocked) {
              // Ligne active = ligne GPS (PK projeté)
              setActiveRowIndex(idx);
            }

            const lastIdx = lastAnchoredRowRef.current;
            const isNewAnchor = lastIdx == null || lastIdx !== idx;

            // 20/11 — Mauvaise précision : la ligne n'est PAS marquée traitée (lastAnchoredRowRef),
            // elle reste candidate aux positions précises suivantes. Avant : LA SAGRERA AV (PK 627,7)
            // écartée sur la 1re position de sortie de tunnel (115 m), puis jamais rattrapée malgré
            // 50 positions à 6-30 m (9712 des 18/10, 27/10, 20/11 ; 9710 du 11/10 ; 9714 du 22/10).
            const recalageAccuracyTooPoor =
              accuracyM != null && accuracyM > GPS_RECALAGE_MAX_ACCURACY_M;
            if (isNewAnchor && recalageAccuracyTooPoor) {
              if (lastPoorAccuracySkipRowRef.current !== idx) {
                lastPoorAccuracySkipRowRef.current = idx;
                logTestEvent("ft:delta:gps-recalage:skip", {
                  rowIndex: idx,
                  pk: entry?.pk ?? null,
                  dependencia: entry?.dependencia ?? null,
                  reason: "accuracy_too_poor_for_recalage",
                  accuracyM,
                  maxAccuracyM: GPS_RECALAGE_MAX_ACCURACY_M,
                  retryOnNextFix: true,
                });
              }
            } else if (isNewAnchor) {
              lastAnchoredRowRef.current = idx;

              // 10/10 — PREMIER ancrage depuis le Play / le redémarrage à chaud : si la ligne est
              // déjà dépassée (> 150 m), « maintenant - heure de la ligne » surestime le retard
              // du temps de trajet depuis cette ligne (+4 au lieu de +3 pendant 90 s, 9705).
              //  - delta antérieur conservé (redémarrage à chaud) : on le garde, on le resynchronise ;
              //  - sinon : delta interpolé entre cette ligne et la suivante dotée d'une heure.
              const firstAnchor = lastIdx == null;
              const keepDeltaAfterReset = keepDeltaAfterResetRef.current;
              if (firstAnchor) keepDeltaAfterResetRef.current = false;
              let passedKm = 0;
              let nextHourRow: { idx: number; min: number; s: number } | null = null;
              const rowSList = rowSKmList();
              const rowS = rowSList[idx] ?? null;
              if (firstAnchor && sKmForRows != null && rowS != null) {
                let fS: number | null = null;
                let lS: number | null = null;
                for (const s of rowSList) if (s != null) { fS = s; break; }
                for (let i = rowSList.length - 1; i >= 0; i--) if (rowSList[i] != null) { lS = rowSList[i]; break; }
                const dir = fS != null && lS != null && lS < fS ? -1 : 1;
                passedKm = (sKmForRows - rowS) * dir;
                for (let j = idx + 1; j < rawEntries.length; j++) {
                  const sj = rowSList[j];
                  if (sj == null) continue;
                  const mj = parseHoraToMinutes(resolveHoraForRowIndex(j));
                  if (mj != null) { nextHourRow = { idx: j, min: mj, s: sj }; break; }
                }
              }
              const firstAnchorAlreadyPassed = firstAnchor && passedKm > 0.15;

              const lastDeltaRecalage = lastDeltaRecalageRef.current;
              const gpsRecalageBlockedByManual =
                lastDeltaRecalage != null &&
                lastDeltaRecalage.source === "MANUAL" &&
                lastDeltaRecalage.rowIndex === idx;

              // Garde-fou stand-by/arrêt : ne PAS recaler le delta tant que le train est
              // à l'arrêt (stand-by initial au Play, ou arrêt détecté). Le delta initial
              // se calcule au DÉPART réel (chemin gps:arret:departure-confirmed), jamais
              // à l'entrée en stand-by. Corrige le delta prématuré à l'origine.
              const blockedByStopOrStandby =
                standbyLockedRowRef.current != null || stationArretRef.current != null;

              if (firstAnchorAlreadyPassed && keepDeltaAfterReset && autoScrollBaseRef.current) {
                const base = autoScrollBaseRef.current;
                recalibrateFromRowRef.current = idx;
                window.dispatchEvent(
                  new CustomEvent("ft:delta:base-sync", {
                    detail: { firstHoraMin: base.firstHoraMin, realMinFloat: base.realMinFloat },
                  })
                );
                const fd = base.fixedDelay;
                const text = fd === 0 ? "0 min" : fd > 0 ? `+ ${fd} min` : `- ${-fd} min`;
                if (effectiveFtViewRef.current === "ES") {
                  window.dispatchEvent(
                    new CustomEvent("lim:schedule-delta", {
                      detail: { text, isLargeDelay: Math.abs(fd) >= 5, deltaSec: base.deltaSec },
                    })
                  );
                }
                logTestEvent("ft:delta:gps-recalage:skip", {
                  rowIndex: idx,
                  pk: entry?.pk ?? null,
                  dependencia: entry?.dependencia ?? null,
                  reason: "first_anchor_row_already_passed_keep_delta",
                  passedKm: Math.round(passedKm * 1000) / 1000,
                  fixedDelay: fd,
                  deltaSec: base.deltaSec,
                });
              } else if (gpsRecalageBlockedByManual) {
                logTestEvent("ft:delta:gps-recalage:skip", {
                  rowIndex: idx,
                  pk: entry?.pk ?? null,
                  dependencia: entry?.dependencia ?? null,
                  reason: "manual_recalage_already_done_on_same_row",
                  lastDeltaRecalageSource: lastDeltaRecalage.source,
                  lastDeltaRecalageTs: lastDeltaRecalage.ts,
                });
              } else if (blockedByStopOrStandby) {
                logTestEvent("ft:delta:gps-recalage:skip", {
                  rowIndex: idx,
                  pk: entry?.pk ?? null,
                  dependencia: entry?.dependencia ?? null,
                  reason: "train_stopped_or_standby",
                  standbyLockedRow: standbyLockedRowRef.current,
                  arretActive: stationArretRef.current != null,
                });
              } else {
                // ✅ Définition métier d’un point d’ancrage GPS :
                // ligne portant une heure de départ RÉELLE (non interpolée),
                // qu’elle vienne du PDF Espagne ou des données fixes France.
                const departHoraText = resolveHoraForRowIndex(idx);
                const departMinutes = parseHoraToMinutes(departHoraText);

                const entryNetwork = String((entry as any)?.network ?? "").trim();
                const entryPkRfn = String((entry as any)?.pk_rfn ?? "").trim();

                const isForbiddenGpsDeltaAnchor =
                  entryNetwork === "RFN" &&
                  (entryPkRfn === "471.0" || entryPkRfn === "473.3");

                const isGpsDeltaAnchor =
                  !isForbiddenGpsDeltaAnchor &&
                  typeof departHoraText === "string" &&
                  departHoraText.trim().length > 0 &&
                  departMinutes != null;

                if (!isGpsDeltaAnchor) {
                  logTestEvent("ft:delta:gps-recalage:skip", {
                    rowIndex: idx,
                    pk: entry?.pk ?? null,
                    dependencia: entry?.dependencia ?? null,
                    reason: isForbiddenGpsDeltaAnchor
                      ? "gps_row_forbidden_delta_anchor"
                      : "gps_row_without_real_departure_time",
                  });
                } else {
                  // En mode GPS : si une heure d'arrivée a été calculée pour cette ligne,
                  // on l'utilise pour le calcul du delta (objectif : heure réelle d'arrivée).
                  let usedMinutes: number | null = departMinutes;
                  let usedHoraText: string = departHoraText;
                  let usedSource: "DEPART" | "ARRIVEE" | "INTERPOLE" = "DEPART";
                  let anchorType: "REAL_DEPARTURE_TIME" | "INTERPOLATED_FIRST_ANCHOR" = "REAL_DEPARTURE_TIME";

                  let arrivalMinutes: number | null = null;
                  const arrivalList = arrivalEventsRef.current || [];
                  const arrivalMatch = arrivalList.find((ev) => ev.rowIndex === idx);

                  if (arrivalMatch && Number.isFinite(arrivalMatch.arrivalMin)) {
                    arrivalMinutes = arrivalMatch.arrivalMin;
                  }

                  if (referenceModeRef.current === "GPS" && arrivalMinutes != null) {
                    usedMinutes = arrivalMinutes;
                    usedHoraText = formatMinutesToHora(arrivalMinutes);
                    usedSource = "ARRIVEE";
                  }

                  // 10/10 — premier ancrage sur une ligne déjà dépassée, sans delta antérieur :
                  // heure attendue interpolée entre le DÉPART de cette ligne et la ligne suivante
                  // dotée d'une heure, au prorata de la distance parcourue.
                  if (
                    firstAnchorAlreadyPassed &&
                    departMinutes != null &&
                    nextHourRow != null &&
                    rowS != null &&
                    sKmForRows != null &&
                    nextHourRow.min >= departMinutes
                  ) {
                    const span = nextHourRow.s - rowS;
                    const frac = span !== 0 ? Math.max(0, Math.min(1, (sKmForRows - rowS) / span)) : 0;
                    const interp = departMinutes + frac * (nextHourRow.min - departMinutes);
                    if (Number.isFinite(interp)) {
                      usedMinutes = interp;
                      const hh = Math.floor(interp / 60);
                      const mm = Math.floor(interp % 60);
                      const ss = Math.round((interp - Math.floor(interp)) * 60);
                      usedHoraText = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
                      usedSource = "INTERPOLE";
                      anchorType = "INTERPOLATED_FIRST_ANCHOR";
                    }
                  }

                  if (usedMinutes != null) {
                    // 1) On note la ligne pour les futurs démarrages du mode horaire
                    recalibrateFromRowRef.current = idx;

                    // 2) On recalcule le delta réel (maintenant - heure utilisée)
                    const now = new Date();

                    const nowMinInt = now.getHours() * 60 + now.getMinutes();
                    const nowMinFloat = nowMinInt + now.getSeconds() / 60;
                    const nowTotalSec = nowMinInt * 60 + now.getSeconds();

                    const usedTotalSec = usedMinutes * 60;
                    const deltaSec = nowTotalSec - usedTotalSec;
                    const fixedDelay = Math.round(deltaSec / 60);

                    // 3) On recale la base interne du mode horaire sur cette ligne
                    autoScrollBaseRef.current = {
                      realMinInt: nowMinInt,
                      realMinFloat: nowMinFloat,
                      firstHoraMin: usedMinutes,
                      fixedDelay,
                      deltaSec,
                    };
                    // 11/11 — un recalage réussi rend caduque toute heure de départ en attente
                    // (elle ne doit pas ressortir à une reprise de stand-by ultérieure).
                    recalibrateAtTimeRef.current = null;

                    // Sync vers useTrainDist (FTHorizontal)
                    window.dispatchEvent(new CustomEvent("ft:delta:base-sync", {
                      detail: { firstHoraMin: usedMinutes, realMinFloat: nowMinFloat },
                    }));

                    lastDeltaRecalageRef.current = {
                      rowIndex: idx,
                      source: "GPS",
                      ts: Date.now(),
                    };

                    logTestEvent("ft:delta:recalage:mark", {
                      rowIndex: idx,
                      source: "GPS",
                    });

                    // 4) On met à jour immédiatement le delta affiché dans la TitleBar
                    const text =
                      fixedDelay === 0
                        ? "0 min"
                        : fixedDelay > 0
                        ? `+ ${fixedDelay} min`
                        : `- ${-fixedDelay} min`;

                    if (effectiveFtView === "ES") {
                      window.dispatchEvent(
                        new CustomEvent("lim:schedule-delta", {
                          detail: {
                            text,
                            isLargeDelay: Math.abs(fixedDelay) >= 5,
                            deltaSec,
                          },
                        })
                      );
                    }

                    const nowHHMM =
                      now.getHours().toString().padStart(2, "0") +
                      ":" +
                      now.getMinutes().toString().padStart(2, "0");

                    console.log(
                      "[FT][gps] Recalage horaire via GPS (real-anchor) — source=",
                      usedSource,
                      "| used=",
                      usedHoraText,
                      "(",
                      usedMinutes,
                      "min ) / now=",
                      nowHHMM,
                      " => delta=",
                      fixedDelay,
                      "min (ligne index=",
                      idx,
                      ")"
                    );

                    logTestEvent("ft:delta:gps-recalage", {
                      rowIndex: idx,
                      nowHHMM,
                      fixedDelay,
                      deltaSec,
                      pk: entry?.pk ?? null,
                      dependencia: entry?.dependencia ?? null,

                      // détails recalage
                      usedSource,
                      usedHora: usedHoraText,
                      usedMinutes,

                      // debug ancrage
                      anchorType,
                      departHora: departHoraText || null,
                      departMinutes: departMinutes ?? null,
                      arrivalMinutes,
                      sKm: sKmForRows != null ? Math.round(sKmForRows * 1000) / 1000 : null,
                      rowSKm: rowS != null ? Math.round(rowS * 1000) / 1000 : null,
                      passedKm: firstAnchor ? Math.round(passedKm * 1000) / 1000 : null,
                      nextHourRowIndex: nextHourRow ? nextHourRow.idx : null,
                    });
                  } else {
                    logTestEvent("ft:delta:gps-recalage:skip", {
                      rowIndex: idx,
                      pk: entry?.pk ?? null,
                      dependencia: entry?.dependencia ?? null,
                      reason: "gps_anchor_without_usable_time",
                    });
                  }
                }
              }
            }
          }
        } else {
          console.log(
            "[FT][gps] pk≈",
            pk,
            " → aucune ligne FT correspondante trouvée"
          );
        }
      }
    };

    window.addEventListener("gps:position", handler as EventListener);
    return () => {
      window.removeEventListener("gps:position", handler as EventListener);
      // On nettoie aussi le timer d'hystérésis au démontage
      if (orangeTimeoutRef.current !== null) {
        window.clearTimeout(orangeTimeoutRef.current);
        orangeTimeoutRef.current = null;
      }
      orangeTimeoutStartedAtRef.current = null;
    };
  }, [rawEntries, referenceMode, heuresDetectees]);

  //
  // ===== 4. HELPERS REMARQUES ROUGES =================================
  //
  // Radio et ETCS : la valeur est entourée d'un petit cercle sur le document
  // source (Ⓖ, ①). Dans l'ancien format le cercle était DANS la donnée
  // ("◯ GSMR", "①") ; le 2026 fournit la valeur brute ("G", "1"), on dessine
  // donc le cercle. Même rendu que l'export PDF de l'éditeur (CircledValue).
  function renderCircledValue(value: unknown) {
    const v = String(value ?? "").trim();
    if (!v) return null;
    return <span className="ft-circled">{v}</span>;
  }

  function renderRedNoteLine(line: string) {
    const firstSpace = line.indexOf(" ");
    const firstToken = firstSpace === -1 ? line : line.slice(0, firstSpace);
    const rest = firstSpace === -1 ? "" : line.slice(firstSpace + 1);

    return (
      <div className="ft-rednote-line">
        <span className="ft-rednote-strong">{firstToken}</span>
        {rest ? " " + rest : ""}
      </div>
    );
  }

  function renderLtvNoteLine(line: string) {
    return <div className="ft-ltvnote-line">{line}</div>;
  }

  function renderDependenciaCell(entry: FTEntry) {
    const hasNotesArray =
      Array.isArray(entry.notes) && entry.notes.length > 0;
    const hasSingleNote = entry.note && entry.note.trim() !== "";

    if (entry.isNoteOnly) {
      return (
        <div className="ft-dependencia-cell">
          {hasNotesArray
            ? entry.notes!.map((line, idx) => (
                <div key={idx}>{renderRedNoteLine(line)}</div>
              ))
            : hasSingleNote
            ? renderRedNoteLine(entry.note!)
            : null}
        </div>
      );
    }

    return (
      <div className="ft-dependencia-cell">
        <div>
          {entry.dependencia ?? ""}
          {/* 18/12 — renvoi de bas de page du train, en exposant comme le livret. */}
          {typeof entry.renvoiNum === "number" ? (
            <sup className="ft-renvoi">({entry.renvoiNum})</sup>
          ) : null}
        </div>

        {hasNotesArray
          ? entry.notes!.map((line, idx) => (
              <div key={idx}>{renderRedNoteLine(line)}</div>
            ))
          : hasSingleNote
          ? renderRedNoteLine(entry.note!)
          : null}
      </div>
    );
  }

  //
  // ===== 5. TIMELINE VITESSE / POINTS DE RUPTURE ======================
  //
  type SpeedInfo = { v: number; highlight: boolean };

  function extractSpeedTimeline(
    entries: FTEntry[],
    seed: SpeedInfo | null
  ): {
    speedMap: Record<string, SpeedInfo>;
    breakpointsArr: string[];
  } {
    const speedMap: Record<string, SpeedInfo> = {};
    const breakpointsArr: string[] = [];

    let currentSpeed: number | null = seed ? seed.v : null;
    let currentHighlight = seed ? seed.highlight : false;

    for (const e of entries) {
      if (e.isNoteOnly) continue;

      const pk = e.pk;

      const previousSpeed = currentSpeed;

      if (typeof e.vmax === "number" && !isNaN(e.vmax)) {
        currentSpeed = e.vmax;
        currentHighlight = !!(e as any).vmax_highlight;
      }

      if (
        pk &&
        previousSpeed !== null &&
        currentSpeed !== null &&
        currentSpeed !== previousSpeed
      ) {
        breakpointsArr.push(pk);
      }

      if (pk && currentSpeed !== null) {
        speedMap[pk] = {
          v: currentSpeed,
          highlight: currentHighlight,
        };
      }
    }

    return {
      speedMap,
      breakpointsArr,
    };
  }

  const firstVisiblePk = useMemo(() => {
    const e = rawEntries.find((e) => !e.isNoteOnly && e.pk);
    return e?.pk ?? null;
  }, [rawEntries]);

  function computeSeedSpeed(
    pkStart: string | null,
    isOddFlag: boolean | null
  ): SpeedInfo | null {
    if (!pkStart || isOddFlag === null) return null;

    // IMPORTANT :
    // on reprend exactement la même orientation que rawEntries
    // pour éviter un seed calculé dans le mauvais sens.
    // ⚠️ 13/08 : PLUS d'inversion — rawEntries n'inverse plus (les deux tables
    // sont stockées dans l'ordre de parcours). L'ancien `.reverse()` ici cassait
    // précisément l'invariant que ce commentaire promet.
    const baseOriented: FTEntry[] = isOddFlag
      ? getFtLignePair(trainNumber)
      : getFtLigneImpair(trainNumber);

    const idxStart = baseOriented.findIndex(
      (e) => !e.isNoteOnly && e.pk === pkStart
    );

    let currentSpeed: number | null = null;
    let currentHighlight = false;

    if (idxStart > 0) {
      for (let i = 0; i < idxStart; i++) {
        const e = baseOriented[i];
        if (typeof e.vmax === "number" && !isNaN(e.vmax)) {
          currentSpeed = e.vmax;
          currentHighlight = !!(e as any).vmax_highlight;
        }
      }
    }

    console.log("[VMAX SEED DEBUG]", JSON.stringify({
      pkStart,
      isOddFlag,
      idxStart,
      first10: baseOriented
        .filter((e) => !e.isNoteOnly && e.pk)
        .slice(0, 10)
        .map((e) => ({
          pk: e.pk,
          vmax: e.vmax ?? null,
          dependencia: e.dependencia ?? "",
        })),
      currentSpeed,
      currentHighlight,
    }));

    if (idxStart <= 0 || currentSpeed === null) return null;

    return { v: currentSpeed, highlight: currentHighlight };
  }

  const seedSpeed = useMemo(
    () => computeSeedSpeed(firstVisiblePk, isOdd),
    [firstVisiblePk, isOdd]
  );

  const { speedMap, breakpointsArr } = useMemo(
    () => extractSpeedTimeline(rawEntries, seedSpeed),
    [rawEntries, seedSpeed]
  );

  const breakpointsSet = useMemo(
    () => new Set<string>(breakpointsArr),
    [breakpointsArr]
  );

  const firstPk = useMemo(() => {
    const e = rawEntries.find((e) => !e.isNoteOnly && e.pk);
    return e?.pk ?? null;
  }, [rawEntries]);

  const lastPk = useMemo(() => {
    for (let i = rawEntries.length - 1; i >= 0; i--) {
      const e = rawEntries[i];
      if (!e.isNoteOnly && e.pk) {
        return e.pk;
      }
    }
    return null;
  }, [rawEntries]);

  //
  // ===== 6. CONSTRUCTION DU TBODY ====================================
  //
  const rows: JSX.Element[] = [];

  function isEligible(e: FTEntry): boolean {
    if ((e as any).isNoteOnly) return false;

    // Les heures détectées (ft:heures) sont celles de la FT Espagne (ADIF).
    // Quand on affiche la FT complète (avec la partie France), certaines lignes "techniques"
    // ne doivent PAS consommer le curseur d'heures, sinon décalage global.
const net = (e as any).network as string | undefined;

// ✅ Train whitelisté => les heures détectées proviennent de la FT ADIF,
// donc seules les lignes ADIF consomment le curseur (sinon décalage).
const hasFranceFtLocal = !!trainNumber && FT_FR_WHITELIST.has(trainNumber);
if (hasFranceFtLocal) {
  if (net && net !== "ADIF") return false; // exclut RFN + LFP + tout le reste
} else {
  // garde-fou historique
  if (net === "RFN") return false;
}

    const s = (e.pk ?? "").toString().trim();
    const d = (e.dependencia ?? "").toString().trim();

    // Exclure les lignes techniques intermédiaires (elles n'ont pas d'heure dans le PDF ADIF)
    const dUp = d.toUpperCase();
    if (
      dUp.includes("LFP PK") ||
      dUp.includes("POINT TECHNIQUE") ||
      dUp.includes("LIMITE RFN")
    ) {
      return false;
    }

    return s.length > 0 && d.length > 0;
  }

  const eligibleIndices: number[] = [];

  // --- Pré-calcul des segments de vitesse ---
  const speedSegmentIndex: number[] = [];
  const segmentPkLists = new Map<number, string[]>();

  let currentSegmentId = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const e = rawEntries[i];

    if (!e.isNoteOnly && e.pk) {
      const pk = e.pk;
      const isBreakpoint =
        breakpointsSet.has(pk) && pk !== firstPk && pk !== lastPk;

      if (currentSegmentId === 0) {
        currentSegmentId = 1;
      }

      if (isBreakpoint && i !== 0) {
        currentSegmentId++;
      }

      speedSegmentIndex[i] = currentSegmentId;

      if (!segmentPkLists.has(currentSegmentId)) {
        segmentPkLists.set(currentSegmentId, []);
      }
      segmentPkLists.get(currentSegmentId)!.push(pk);
    } else {
      speedSegmentIndex[i] = currentSegmentId;
    }
  }

  const segmentLabelRowIndex = new Map<number, number>();
  const segmentSpeed = new Map<number, SpeedInfo>();

  {
    for (let i = 0; i < rawEntries.length; i++) {
      const segId = speedSegmentIndex[i] ?? 0;
      if (segId <= 0) continue;

      if (segmentLabelRowIndex.has(segId)) continue;

      const e = rawEntries[i];
      if (e.isNoteOnly || !e.pk) continue;

      segmentLabelRowIndex.set(segId, i);
    }

    for (const [segId, pkList] of segmentPkLists.entries()) {
      let info: SpeedInfo | null = null;
      for (const pk of pkList) {
        const s = speedMap[pk];
        if (s) {
          info = s;
          break;
        }
      }
      if (info) {
        segmentSpeed.set(segId, info);
      }
    }
  }
   // --- Pré-calcul des segments Radio (logique propagation + changement de valeur) ---
  const radioSegmentIndex: number[] = [];
  const radioLabelRowIndex = new Map<number, number>();
  const radioValueBySeg = new Map<number, string>();

  {
    let currentRadioSegId = 0;
    let propagatedRadio = "";
    let previousSegmentValue = "";

    for (let i = 0; i < rawEntries.length; i++) {
      const e: any = rawEntries[i];

      if (e?.isNoteOnly) {
        radioSegmentIndex[i] = currentRadioSegId;
        continue;
      }

      const rawVal = String(e?.radio ?? "").trim();

      // Une nouvelle valeur explicite remplace la valeur propagée
      if (rawVal) {
        propagatedRadio = rawVal;
      }

      // Tant qu'on n'a encore aucune valeur radio, pas de segment exploitable
      if (!propagatedRadio) {
        radioSegmentIndex[i] = 0;
        continue;
      }

      // Nouveau segment au premier texte radio rencontré,
      // puis à chaque changement de valeur radio
      if (currentRadioSegId === 0 || propagatedRadio !== previousSegmentValue) {
        currentRadioSegId++;

        if (!radioLabelRowIndex.has(currentRadioSegId)) {
          radioLabelRowIndex.set(currentRadioSegId, i);
        }

        radioValueBySeg.set(currentRadioSegId, propagatedRadio);
        previousSegmentValue = propagatedRadio;
      }

      radioSegmentIndex[i] = currentRadioSegId;
    }
  }

  console.log(
    "[RADIO SEGMENTS JSON]",
    JSON.stringify(Array.from(radioValueBySeg.entries()))
  );

  // --- Pré-calcul des segments ETCS (format 2026) -----------------------------
  // Même principe que Radio : au lieu de répéter la valeur sur chaque ligne, on
  // ouvre un segment au 1er ETCS rencontré puis à chaque changement, et on
  // n'affiche la valeur qu'UNE fois par segment (+ barre de séparation).
  const etcsSegmentIndex: number[] = [];
  const etcsLabelRowIndex = new Map<number, number>();
  const etcsValueBySeg = new Map<number, string>();

  {
    let currentEtcsSegId = 0;
    let propagatedEtcs = "";
    let previousSegmentValue = "";

    for (let i = 0; i < rawEntries.length; i++) {
      const e: any = rawEntries[i];

      if (e?.isNoteOnly) {
        etcsSegmentIndex[i] = currentEtcsSegId;
        continue;
      }

      const rawVal = String(e?.etcs ?? "").trim();
      if (rawVal) propagatedEtcs = rawVal;

      if (!propagatedEtcs) {
        etcsSegmentIndex[i] = 0;
        continue;
      }

      if (currentEtcsSegId === 0 || propagatedEtcs !== previousSegmentValue) {
        currentEtcsSegId++;
        if (!etcsLabelRowIndex.has(currentEtcsSegId)) {
          etcsLabelRowIndex.set(currentEtcsSegId, i);
        }
        etcsValueBySeg.set(currentEtcsSegId, propagatedEtcs);
        previousSegmentValue = propagatedEtcs;
      }

      etcsSegmentIndex[i] = currentEtcsSegId;
    }
  }

  // --- Pré-calcul des segments Bloqueo (recalculés dans l’ordre affiché) ---
  const bloqueoSegmentIndex: number[] = [];
  const bloqueoLabelRowIndex = new Map<number, number>();
  const bloqueoValueBySeg = new Map<number, string>();
  const bloqueoBarRows = new Set<number>();
  /**
   * Ligne portant la barre d'OUVERTURE de chaque segment (segments ≥ 2).
   * Doublon volontaire de `bloqueoBarRows` : l'ensemble dit « une barre est
   * dessinée ici », cette table dit « ce segment-là commence à cette barre » —
   * c'est ce que demande la couche du scroll intelligent, qui raisonne par
   * segment et non par ligne.
   */
  const bloqueoBarRowBySeg = new Map<number, number>();

  {
    let currentBloqueoSegId = 0;
    let prevValue = "";
    let previousDataRowIndex: number | null = null;

    for (let i = 0; i < rawEntries.length; i++) {
      const e: any = rawEntries[i];

      if (e?.isNoteOnly) {
        bloqueoSegmentIndex[i] = currentBloqueoSegId;
        continue;
      }

      const val = String(e?.bloqueo ?? "").trim();

      if (val && val !== prevValue) {
        // À partir du 2e segment, la barre se place sur la ligne de données
        // juste avant le nouveau texte de Bloqueo.
        const ligneBarre =
          currentBloqueoSegId > 0 && previousDataRowIndex !== null
            ? previousDataRowIndex
            : null;
        if (ligneBarre !== null) {
          bloqueoBarRows.add(ligneBarre);
        }

        currentBloqueoSegId =
          currentBloqueoSegId === 0 ? 1 : currentBloqueoSegId + 1;
        prevValue = val;

        if (ligneBarre !== null) {
          bloqueoBarRowBySeg.set(currentBloqueoSegId, ligneBarre);
        }

        if (!bloqueoLabelRowIndex.has(currentBloqueoSegId)) {
          bloqueoLabelRowIndex.set(currentBloqueoSegId, i);
        }
        bloqueoValueBySeg.set(currentBloqueoSegId, val);
      }

      bloqueoSegmentIndex[i] = currentBloqueoSegId;
      previousDataRowIndex = i;
    }
  }

  // --- Pré-calcul du type de surlignage CSV (stratégie historique basée sur CSV_ZONES) ---
  const csvHighlightByIndex: ("none" | "full" | "top" | "bottom")[] = [];

  // Par défaut : aucun surlignage
  for (let i = 0; i < rawEntries.length; i++) {
    csvHighlightByIndex[i] = "none";
  }

  // Première vraie ligne affichée
  const firstDisplayedDataIndex = (() => {
    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      if (!e.pk || e.isNoteOnly) continue;

      const pkNum = Number(e.pk);
      if (Number.isNaN(pkNum)) continue;

      return i;
    }
    return -1;
  })();

  // Règle métier :
  // si la première vraie ligne affichée appartient déjà à une zone CSV,
  // alors cette première zone visible ne doit pas être surlignée.
  let firstVisibleCsvZoneSkipped = false;

  if (currentCsvSens) {
    const zonesForSens = CSV_ZONES.filter((z) => z.sens === currentCsvSens);

    for (const zone of zonesForSens) {
      const pkMin = Math.min(zone.pkFrom, zone.pkTo);
      const pkMax = Math.max(zone.pkFrom, zone.pkTo);

      const matchingIndices: number[] = [];

      for (let i = 0; i < rawEntries.length; i++) {
        const e = rawEntries[i];
        if (!e.pk || e.isNoteOnly) continue;

        const pkNum = Number(e.pk);
        if (Number.isNaN(pkNum)) continue;

        if (pkNum >= pkMin && pkNum <= pkMax) {
          matchingIndices.push(i);
        }
      }

      if (matchingIndices.length === 0) continue;

      const firstZoneIsAlreadyOpenAtTop =
        !firstVisibleCsvZoneSkipped &&
        firstDisplayedDataIndex >= 0 &&
        matchingIndices.includes(firstDisplayedDataIndex);

      if (firstZoneIsAlreadyOpenAtTop) {
        firstVisibleCsvZoneSkipped = true;

        console.log(
          "[CSV FIRST ZONE SKIPPED FT]",
          JSON.stringify({
            sens: currentCsvSens,
            firstDisplayedDataIndex,
            zone: {
              pkFrom: zone.pkFrom,
              pkTo: zone.pkTo,
            },
            matchingIndices,
            matchingPks: matchingIndices.map((idx) => rawEntries[idx]?.pk ?? ""),
          })
        );

        continue;
      }

      if (matchingIndices.length === 1) {
        csvHighlightByIndex[matchingIndices[0]] = "full";
        continue;
      }

      for (let j = 0; j < matchingIndices.length; j++) {
        const idx = matchingIndices[j];

        if (j === 0) {
          csvHighlightByIndex[idx] = "bottom";
        } else if (j === matchingIndices.length - 1) {
          csvHighlightByIndex[idx] = "top";
        } else {
          csvHighlightByIndex[idx] = "full";
        }
      }
    }
  }

  // --- Réconciliation CSV stratégie B ---
  // Désactivée temporairement pour vérifier si elle casse le rendu historique.
  // On conserve uniquement la logique historique basée sur CSV_ZONES.

  console.log(
    "[CSV ZONES JSON]",
    JSON.stringify({
      sens: currentCsvSens,
      zones: currentCsvSens ? CSV_ZONES.filter((z) => z.sens === currentCsvSens) : [],
      rows: rawEntries.map((e: any, i: number) => ({
        i,
        pk: e?.pk ?? "",
        note: !!e?.isNoteOnly,
        highlight: csvHighlightByIndex[i],
      })),
    })
  );

  console.log(
    "[CSV GIRONA WINDOW FT]",
    JSON.stringify({
      sens: currentCsvSens,
      zones: (currentCsvSens ? CSV_ZONES.filter((z) => z.sens === currentCsvSens) : []).filter(
        (z) => {
          const pkMin = Math.min(z.pkFrom, z.pkTo);
          const pkMax = Math.max(z.pkFrom, z.pkTo);
          return pkMin <= 715.5 && pkMax >= 714.7;
        }
      ),
      rows: rawEntries
        .map((e: any, i: number) => ({
          i,
          pk: e?.pk ?? "",
          dependencia: e?.dependencia ?? "",
          note: !!e?.isNoteOnly,
          csv: !!e?.csv,
          highlight: csvHighlightByIndex[i],
        }))
        .filter((row) =>
          ["716.8", "715.5", "714.7", "713.2", "710.7"].includes(row.pk)
        ),
    })
  );

  console.log(
    "[CSV LA SAGRERA WINDOW FT]",
    JSON.stringify({
      sens: currentCsvSens,
      zones: (currentCsvSens ? CSV_ZONES.filter((z) => z.sens === currentCsvSens) : []).filter(
        (z) => {
          const pkMin = Math.min(z.pkFrom, z.pkTo);
          const pkMax = Math.max(z.pkFrom, z.pkTo);
          return pkMin <= 629.4 && pkMax >= 627.7;
        }
      ),
      rows: rawEntries
        .map((e: any, i: number) => ({
          i,
          pk: e?.pk ?? "",
          dependencia: e?.dependencia ?? "",
          note: !!e?.isNoteOnly,
          csv: !!e?.csv,
          highlight: csvHighlightByIndex[i],
        }))
        .filter((row) => row.i >= 4 && row.i <= 11),
    })
  );

  console.log(
    "[CSV BARCELONA SANTS WINDOW FT]",
    JSON.stringify({
      sens: currentCsvSens,
      zones: (currentCsvSens ? CSV_ZONES.filter((z) => z.sens === currentCsvSens) : []).filter(
        (z) => {
          const pkMin = Math.min(z.pkFrom, z.pkTo);
          const pkMax = Math.max(z.pkFrom, z.pkTo);
          return pkMin <= 621.7 && pkMax >= 621.0;
        }
      ),
      rows: rawEntries
        .map((e: any, i: number) => ({
          i,
          pk: e?.pk ?? "",
          dependencia: e?.dependencia ?? "",
          note: !!e?.isNoteOnly,
          csv: !!e?.csv,
          highlight: csvHighlightByIndex[i],
        }))
        .filter((row) =>
          ["623.8", "621.7", "621.0"].includes(row.pk)
        ),
    })
  );

  for (let i = 0; i < rawEntries.length; i++) {
    const e = rawEntries[i];
    if (isEligible(e)) eligibleIndices.push(i);
  }

  const totalEligible = eligibleIndices.length;
  const assignedCount = Math.min(heuresDetectees.length, totalEligible);
  console.log(
    "[FT] Mapping heures -> lignes éligibles (S&D):",
    `${assignedCount}/${totalEligible}`,
    {
      eligibleIndices: eligibleIndices.slice(0, 30),
      heures: heuresDetectees.slice(0, assignedCount),
    }
  );

  let previousHoraForConc: string | null = null;

  const firstNonNoteIndex = (() => {
    for (let i = 0; i < rawEntries.length; i++) {
      if (!rawEntries[i].isNoteOnly) return i;
    }
    return -1;
  })();

  useEffect(() => {
    firstNonNoteIndexRef.current = firstNonNoteIndex;
  }, [firstNonNoteIndex]);

  const lastNonNoteIndex = (() => {
    for (let i = rawEntries.length - 1; i >= 0; i--) {
      if (!rawEntries[i].isNoteOnly) return i;
    }
    return -1;
  })();

  // ── DESCRIPTEURS DE SEGMENTS DU SCROLL INTELLIGENT ────────────────────────
  // Traduction des cinq pré-calculs ci-dessus dans le seul vocabulaire que
  // connaît la couche en surimpression : « telle valeur, ouverte à telle ligne,
  // sous barre ou non ». Aucune notion de visibilité ici — la géométrie et le
  // calage sont l'affaire de `recalculerEtiquettes` / `majEtiquettes`.
  //
  // `sousBarre` dit où commence VISUELLEMENT le segment. Les barres de
  // séparation sont dessinées à `top: 50%` de leur ligne : un segment qui s'en
  // ouvre une commence donc au CENTRE de cette ligne, et son étiquette se pose
  // juste dessous — exactement ce que faisait l'ancienne ligne intermédiaire
  // pour la Vmax. Le tout premier segment d'une colonne n'a pas de barre : il
  // commence au bord haut de sa ligne.
  {
    const bloc: FtLabelSeg[] = [];
    for (const [segId, valeur] of bloqueoValueBySeg.entries()) {
      // ⚠️ La barre du Bloc n'est PAS sur la ligne du nouveau texte : elle est
      // sur la ligne de données qui la PRÉCÈDE (cf. `bloqueoBarRows`). Le
      // segment s'ouvre donc une ligne plus haut que son texte.
      const ligneBarre = bloqueoBarRowBySeg.get(segId);
      const ligneTexte = bloqueoLabelRowIndex.get(segId);
      const ligneDebut = ligneBarre ?? ligneTexte;
      if (ligneDebut === undefined) continue;
      bloc.push({ valeur, ligneDebut, sousBarre: ligneBarre !== undefined });
    }

    const vmax: FtLabelSeg[] = [];
    for (const [segId, info] of segmentSpeed.entries()) {
      const ligneDebut = segmentLabelRowIndex.get(segId);
      if (ligneDebut === undefined) continue;
      if (typeof info?.v !== "number") continue;
      const e = rawEntries[ligneDebut] as any;
      // Même test que `showVBar` au rendu : une barre de V marque un point de
      // rupture, jamais les extrémités du parcours.
      const sousBarre =
        !!e?.pk &&
        breakpointsSet.has(e.pk) &&
        e.pk !== firstPk &&
        e.pk !== lastPk;
      vmax.push({ valeur: String(info.v), ligneDebut, sousBarre });
    }

    const radio: FtLabelSeg[] = [];
    for (const [segId, valeur] of radioValueBySeg.entries()) {
      const ligneDebut = radioLabelRowIndex.get(segId);
      if (ligneDebut === undefined) continue;
      radio.push({ valeur, ligneDebut, sousBarre: segId > 1 });
    }

    const etcs: FtLabelSeg[] = [];
    for (const [segId, valeur] of etcsValueBySeg.entries()) {
      const ligneDebut = etcsLabelRowIndex.get(segId);
      if (ligneDebut === undefined) continue;
      etcs.push({ valeur, ligneDebut, sousBarre: segId > 1 });
    }

    // La rampe n'a pas de pré-calcul par segment : ses segments étaient comptés
    // au fil du rendu (`rcCurrentSegmentId`). On les reconstitue ici, à
    // l'identique — barre sur la ligne `rc_bar`, qui OUVRE le segment, et valeur
    // = première rampe non vide du segment, ligne de barre exclue.
    const rampe: FtLabelSeg[] = [];
    {
      let courant: FtLabelSeg | null = null;
      for (let i = 0; i < rawEntries.length; i++) {
        const e = rawEntries[i] as any;
        if (e?.isNoteOnly) continue;
        const barre = !!e?.rc_bar && i !== firstNonNoteIndex;
        if (courant === null) {
          courant = { valeur: "", ligneDebut: i, sousBarre: false };
          rampe.push(courant);
        } else if (barre) {
          courant = { valeur: "", ligneDebut: i, sousBarre: true };
          rampe.push(courant);
        }
        if (!courant.valeur && !barre && typeof e?.rc === "number") {
          courant.valeur = String(e.rc);
        }
      }
    }

    // Trié par ligne d'ouverture : `recalculerEtiquettes` prend le bas d'un
    // segment sur le haut du suivant, l'ordre est donc porteur de sens.
    const parLigne = (a: FtLabelSeg, b: FtLabelSeg) => a.ligneDebut - b.ligneDebut;
    scrollSegmentsRef.current = {
      bloc: bloc.sort(parLigne),
      vmax: vmax.sort(parLigne),
      radio: radio.sort(parLigne),
      rampe: rampe.sort(parLigne),
      etcs: etcs.sort(parLigne),
    };
  }

  function parseHoraToMinutes(h?: string | null): number | null {
    if (!h) return null;
    // ⚠️ CORRIGÉ le 13/08 — reconnaissance NON ancrée. Les heures du normalisé
    // peuvent porter un suffixe : l'ancienne regex `^HH:MM$` rejetait ces
    // valeurs. Conséquence mesurée : Perpignan (« 13:06+ ») n'avait pas d'heure
    // théorique, donc PAS de point d'interpolation, et la position horaire
    // restait clouée jusqu'à la première ligne suivante datée (13:12).
    //
    // ⚠️ SÉMANTIQUE DU « + » (précisée par l'utilisateur le 14/08, nouveauté du
    // format 2026) : un « + » après l'heure = +30 SECONDES. « 13:06+ » = 13:06:30.
    // D'où le retour en minutes FLOTTANTES (+0.5) — ne pas arrondir ici.
    const txt = h.trim();
    const m = /(\d{1,2}):(\d{2})/.exec(txt);
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
    const demi = /\+/.test(txt) ? 0.5 : 0;
    return hh * 60 + mm + demi;
  }

  function formatMinutesToHora(totalMinutes: number): string {
    const minutesInDay = 24 * 60;
    let t = totalMinutes % minutesInDay;
    if (t < 0) t += minutesInDay;
    const hh = Math.floor(t / 60);
    const mm = t % 60;
    const pad = (n: number) => n.toString().padStart(2, "0");
    return `${pad(hh)}:${pad(mm)}`;
  }

    // ============================================================
  // Export heures Figueres (départ + arrivée) depuis la FT Espagne
  // ============================================================
  const figueresTimes = useMemo(() => {
    // 1) trouver l'index de FIGUERES-VILAFANT
    let figIdx: number | null = null;

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e?.isNoteOnly) continue;

      const depNorm = (e?.dependencia ?? "")
        .toUpperCase()
        .replace(/\s+/g, " ")
        .trim();

      if (depNorm === "FIGUERES-VILAFANT") {
        figIdx = i;
        break;
      }
    }

    if (figIdx == null) {
      return { departureHhmm: null as string | null, arrivalHhmm: null as string | null };
    }

    // 2) heure de départ (même logique que l’affichage)
    const departure = resolveHoraForRowIndex(figIdx);
    const departureHhmm = departure && departure.trim() ? departure.trim() : null;

    // 3) heure d’arrivée = départ - COM (même logique que l’affichage)
    let arrivalHhmm: string | null = null;

    const isOriginOrTerminus = figIdx === firstNonNoteIndex || figIdx === lastNonNoteIndex;

    if (departureHhmm && !isOriginOrTerminus) {
      const codesPourHeure = codesCParHeure[departureHhmm] ?? [];
      const firstCode = codesPourHeure[0];
      const n = Number(firstCode);

      if (Number.isFinite(n) && n > 0) {
        const depMinutes = parseHoraToMinutes(departureHhmm);
        if (depMinutes != null) {
          const arrMinutes = depMinutes - n;
          arrivalHhmm = formatMinutesToHora(arrMinutes);
        }
      }
    }

    return { departureHhmm, arrivalHhmm };
  }, [
    rawEntries,
    codesCParHeure,
    heuresDetectees,
    firstNonNoteIndex,
    lastNonNoteIndex,
  ]);

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("ft:figueres-hhmm", {
        detail: {
          departureHhmm: figueresTimes.departureHhmm,
          arrivalHhmm: figueresTimes.arrivalHhmm,
        },
      })
    );

    // Debug léger (tu peux enlever après validation)
    console.log("[FT] ft:figueres-hhmm", figueresTimes);
  }, [figueresTimes.departureHhmm, figueresTimes.arrivalHhmm]);

  // ── Bloc "prochaine arrêt" : prochaine gare avec pastille jaune après la ligne active ──
  useEffect(() => {
    if (rawEntries.length === 0 || !autoScrollEnabled) {
      window.dispatchEvent(new CustomEvent("lim:next-stop", { detail: null }));
      return;
    }

    // (Format 2026) La recherche de la « dernière entrée valide » servait à
    // inclure la destination, qui n'avait ni COM ni TECN. Le terminus porte
    // désormais une heure d'ARRIVÉE, donc la règle générale le couvre.

    // Fallback : si activeRowIndex dépasse une gare commerciale de plus de 1 km,
    // avancer nextStopAnchorRow (couvre le cas où ni standby ni GPS arret n'a été détecté)
    for (let f = nextStopAnchorRowRef.current + 1; f <= activeRowIndex; f++) {
      const ef = rawEntries[f] as any;
      if (ef?.isNoteOnly) continue;
      // (Format 2026) Arrêt = arrivée et/ou départ, au lieu d'une durée COM > 0.
      const isStopF =
        ((ef?.arrivee ?? "") as string).trim() !== "" ||
        ((ef?.depart ?? "") as string).trim() !== "";
      if (!isStopF) continue;
      const pkF = ef?.pk_internal as number | undefined;
      const pkActive = (rawEntries[activeRowIndex] as any)?.pk_internal as number | undefined;
      if (pkF != null && pkActive != null && Math.abs(pkActive - pkF) > 1.0) {
        nextStopAnchorRowRef.current = f;
      }
    }

    const searchFrom = Math.max(nextStopAnchorRowRef.current, activeRowIndex) + 1;
    let detail: { name: string; pk: string; dep: string; arr: string | null; deltaMin: number } | null = null;
    for (let i = searchFrom; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e.isNoteOnly) continue;
      const dep  = ((e.dependencia ?? "") as string).trim();
      if (!dep) continue;

      // (Format 2026) Arrêt = arrivée et/ou départ. Cette règle couvre déjà le
      // TERMINUS (arrivée seule) : le cas particulier `isLast` disparaît, tout
      // comme le test sur l'arrêt technique `tecn` (colonne supprimée).
      const arrTxt = ((e.arrivee ?? "") as string).trim();
      const depTxt = ((e.depart ?? "") as string).trim();
      if (!arrTxt && !depTxt) continue;

      const pkStr = ((e.pk ?? "") as string).trim();
      const delta = autoScrollBaseRef.current?.fixedDelay ?? 0;
      // L'arrivée est une donnée directe : plus de calcul `hora − com`. Au
      // terminus il n'y a pas de départ, d'où la chaîne vide.
      detail = {
        name: dep,
        pk: pkStr,
        dep: depTxt,
        arr: arrTxt !== "" ? arrTxt : null,
        deltaMin: delta,
      };
      break;
    }
    window.dispatchEvent(new CustomEvent("lim:next-stop", { detail }));
  }, [activeRowIndex, recalibrateTrigger, autoScrollEnabled, rawEntries]);

  // ===== Horaires théoriques (interpolation PK ↔ temps) =====
  // ✅ Règle : entre A -> B, on interpole de :
  // - départ(A)
  // - arrivée(B) si elle existe, sinon départ(B)
  const horaTheoMinutesByIndex = useMemo(() => {
    // 1) Reconstruire les heures de DÉPART par index (même logique que l'affichage)
    const departMinutesByIndex: Array<number | null> = new Array(rawEntries.length).fill(null);
    const departHoraTextByIndex: Array<string | null> = new Array(rawEntries.length).fill(null);

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      if ((e as any).isNoteOnly) continue;

      // ✅ Source "Espagne" (ADIF) : l'heure vient du NORMALISÉ, ligne par ligne.
      // ⚠️ 13/08 — l'appariement « heures détectées dans le PDF ↔ lignes éligibles »
      // a été retiré : on n'importe plus de fiche train PDF, `heuresDetectees` est
      // donc toujours vide et `entry.hora` n'est plus rempli. Les deux sources
      // étaient taries, ce bloc ne produisait plus aucune heure.
      const horaAssigned = horaFromEntry2026(e);

      // ✅ Source "France" (même logique que l'affichage)
      const net = (e as any).network as ("RFN" | "LFP" | "ADIF" | undefined);

      let horaFrance = "";
      if (net === "RFN" || net === "LFP") {
        const sitKm =
          net === "RFN"
            ? ((e as any).pk_rfn ?? "")
            : ((e as any).pk_lfp ?? "");

        const pkKey = (sitKm ?? "").toString().replace(".", ",");
        const v = getFtFranceHhmm(trainNumber, pkKey);
        horaFrance = typeof v === "string" ? v.trim() : "";
      }

      // ✅ Priorité : heure ADIF/assignée si présente, sinon heure France
      const horaText = (
        (typeof horaAssigned === "string" ? horaAssigned.trim() : "") ||
        horaFrance
      ).trim();

      departHoraTextByIndex[i] = horaText.length > 0 ? horaText : null;
      departMinutesByIndex[i] = parseHoraToMinutes(horaText);
    }

    // 2) Calculer les minutes d'ARRIVÉE pour B si possible (arrivée = départ - COM)
    const arrivalMinutesByIndex: Array<number | null> = new Array(rawEntries.length).fill(null);

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      if ((e as any).isNoteOnly) continue;

      const depMin = departMinutesByIndex[i];
      const horaText = departHoraTextByIndex[i];
      if (depMin == null || !horaText) continue;

      const depNorm = (e.dependencia ?? "")
        .toUpperCase()
        .replace(/\s+/g, " ")
        .trim();

      const isVoyageursStop =
        depNorm === "BARCELONA SANTS" ||
        depNorm === "LA SAGRERA AV" ||
        depNorm === "GIRONA" ||
        depNorm === "FIGUERES-VILAFANT";

      const isOriginOrTerminus = i === firstNonNoteIndex || i === lastNonNoteIndex;

      if (!isVoyageursStop || isOriginOrTerminus) continue;

      const comFromNormalizedRaw = (e as any).com;
      const comFromNormalized =
        typeof comFromNormalizedRaw === "string"
          ? comFromNormalizedRaw.trim()
          : typeof comFromNormalizedRaw === "number" && Number.isFinite(comFromNormalizedRaw)
            ? String(comFromNormalizedRaw)
            : "";

      const codesPourHeure = codesCParHeure[horaText] ?? [];
      const comFromPdf =
        codesPourHeure.length > 0 ? codesPourHeure.join(" ").trim() : "";

      const com = comFromNormalized || comFromPdf;
      const firstCode = com.split(/\s+/)[0];
      const n = Number(firstCode);

      if (Number.isFinite(n) && n > 0) {
        arrivalMinutesByIndex[i] = depMin - n;
      }
    }

    // 3) Interpoler entre ancres consécutives (PK + minute de départ)
    const out: Array<number | null> = [...departMinutesByIndex];

    const getPkNum = (idx: number): number | null => {
      const pkStr = rawEntries[idx]?.pk;
      const pkNum =
        typeof pkStr === "string" || typeof pkStr === "number" ? Number(pkStr) : NaN;
      return Number.isFinite(pkNum) ? pkNum : null;
    };

    let lastAnchorIndex: number | null = null;

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      if ((e as any).isNoteOnly) continue;

      const depB = departMinutesByIndex[i];
      const pkB = getPkNum(i);
      if (depB == null || pkB == null) continue;

      if (lastAnchorIndex == null) {
        lastAnchorIndex = i;
        continue;
      }

      const a = lastAnchorIndex;
      const depA = departMinutesByIndex[a];
      const pkA = getPkNum(a);

      if (depA == null || pkA == null) {
        lastAnchorIndex = i;
        continue;
      }

      // ✅ fin de segment = arrivée(B) si dispo, sinon départ(B)
      const endB = arrivalMinutesByIndex[i] ?? depB;

      const denom = pkB - pkA;
      if (denom === 0) {
        lastAnchorIndex = i;
        continue;
      }

      for (let k = a + 1; k < i; k++) {
        if ((rawEntries[k] as any)?.isNoteOnly) continue;
        if (out[k] != null) continue;

        const pkK = getPkNum(k);
        if (pkK == null) continue;

        let t = (pkK - pkA) / denom; // 0 à A, 1 à B
        if (t < 0) t = 0;
        if (t > 1) t = 1;

        const mk = depA + t * (endB - depA);

        // ✅ garde-fou : ne jamais dépasser les bornes du segment (arrondi inclus)
        const lo = Math.min(depA, endB);
        const hi = Math.max(depA, endB);
        const mkClamped = Math.min(Math.max(mk, lo), hi);

        out[k] = Math.round(mkClamped);
      }

      lastAnchorIndex = i;
    }

    return out;
  }, [rawEntries, heuresDetectees, codesCParHeure, trainNumber]);

  // ===== Horaires théoriques en SECONDES (pondérés par Vmax) — mode test =====
  // Objectif : progression plus réaliste quand Vmax varie + suppression des doublons HH:MM
  // ===== Horaires théoriques en SECONDES (pondérés par Vmax) — mode test =====
  // Objectif : progression plus réaliste quand Vmax varie + suppression des doublons HH:MM
  const horaTheoSecondsByIndex = useMemo(() => {
    // #19 : ces heures à la SECONDE sont calculées EN PERMANENCE (mode test ou
    // non) — seul l'AFFICHAGE est réservé au mode test (cf. cellule Hora). Ainsi
    // le log `ft:theo-schedule` dispose de `sec` même en usage normal.
    const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

    const getPkNum = (idx: number): number | null => {
      const pkStr = rawEntries[idx]?.pk;
      const pkNum =
        typeof pkStr === "string" || typeof pkStr === "number" ? Number(pkStr) : NaN;
      return Number.isFinite(pkNum) ? pkNum : null;
    };

    const getVmaxForIndex = (idx: number): number | null => {
      const e = rawEntries[idx] as any;
      const v = typeof e?.vmax === "number" ? e.vmax : null;
      return v != null && Number.isFinite(v) && v > 0 ? v : null;
    };

    // --------
    // 1) Recalcul des ancres uniquement (départs + arrivées possibles)
    //    (copie contrôlée de la logique de horaTheoMinutesByIndex)
    // --------
    const departMinutesByIndex: Array<number | null> = new Array(rawEntries.length).fill(null);
    const departHoraTextByIndex: Array<string | null> = new Array(rawEntries.length).fill(null);

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e?.isNoteOnly) continue;

      // ⚠️ 13/08 — appariement PDF retiré (cf. commentaire du bloc précédent) :
      // l'heure vient du normalisé, ligne par ligne.
      const horaText = horaFromEntry2026(e);
      departHoraTextByIndex[i] = horaText.length > 0 ? horaText : null;

      // parseHoraToMinutes existe déjà dans ton fichier
      departMinutesByIndex[i] = parseHoraToMinutes(horaText);
    }

    const arrivalMinutesByIndex: Array<number | null> = new Array(rawEntries.length).fill(null);

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e?.isNoteOnly) continue;

      const depMin = departMinutesByIndex[i];
      const horaText = departHoraTextByIndex[i];
      if (depMin == null || !horaText) continue;

      const depNorm = (rawEntries[i].dependencia ?? "")
        .toUpperCase()
        .replace(/\s+/g, " ")
        .trim();

      const isVoyageursStop =
        depNorm === "BARCELONA SANTS" ||
        depNorm === "LA SAGRERA AV" ||
        depNorm === "GIRONA" ||
        depNorm === "FIGUERES-VILAFANT";

      const isOriginOrTerminus = i === firstNonNoteIndex || i === lastNonNoteIndex;
      if (!isVoyageursStop || isOriginOrTerminus) continue;

      const comFromNormalizedRaw = (e as any).com;
      const comFromNormalized =
        typeof comFromNormalizedRaw === "string"
          ? comFromNormalizedRaw.trim()
          : typeof comFromNormalizedRaw === "number" && Number.isFinite(comFromNormalizedRaw)
            ? String(comFromNormalizedRaw)
            : "";

      const codesPourHeure = codesCParHeure[horaText] ?? [];
      const comFromPdf =
        codesPourHeure.length > 0 ? codesPourHeure.join(" ").trim() : "";

      const com = comFromNormalized || comFromPdf;
      const firstCode = com.split(/\s+/)[0];
      const n = Number(firstCode);

      if (Number.isFinite(n) && n > 0) {
        arrivalMinutesByIndex[i] = depMin - n;
      }
    }

    // --------
    // 2) Construire les ancres en secondes (UNIQUEMENT sur les vrais points)
    //    - l’ancre i porte depMin (départ) en secondes
    //    - et pour la borne de segment B, on utilisera arrival(B) si dispo sinon depart(B)
    // --------
    const anchorSecByIndex: Array<number | null> = new Array(rawEntries.length).fill(null);
    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e?.isNoteOnly) continue;

      const depMin = departMinutesByIndex[i];
      const pk = getPkNum(i);
      if (depMin == null || pk == null) continue;

      anchorSecByIndex[i] = Math.round(depMin * 60);
    }

    // --------
    // 3) Remplissage pondéré Vmax entre ancres successives
    // --------
    const out: Array<number | null> = new Array(rawEntries.length).fill(null);

    let lastAnchorIndex: number | null = null;

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i] as any;
      if (e?.isNoteOnly) continue;

      const depB = departMinutesByIndex[i];
      const pkB = getPkNum(i);
      if (depB == null || pkB == null) continue;

      if (lastAnchorIndex == null) {
        // première ancre rencontrée
        out[i] = Math.round(depB * 60);
        lastAnchorIndex = i;
        continue;
      }

      const a = lastAnchorIndex;

      const depA = departMinutesByIndex[a];
      const pkA = getPkNum(a);
      if (depA == null || pkA == null) {
        lastAnchorIndex = i;
        continue;
      }

      // borne B = arrivée(B) si dispo, sinon départ(B)
      const endB = arrivalMinutesByIndex[i] ?? depB;

      const secA = Math.round(depA * 60);
      const secB = Math.round(endB * 60);


      out[a] = secA;
      out[i] = Math.round(depB * 60); // on garde l’affichage “départ B” sur la ligne B (cohérent avec ta colonne)

      const totalSec = secB - secA;
      const totalAbs = Math.abs(totalSec);
      if (totalAbs === 0) {
        lastAnchorIndex = i;
        continue;
      }

      // segments entre a -> i (uniquement sur les points PK valides)
      type Seg = { idxTo: number; w: number };
      const segs: Seg[] = [];

      // 1) Liste des indices ayant un PK exploitable entre a..i
      const idxPts: number[] = [];
      for (let k = a; k <= i; k++) {
        const ee = rawEntries[k] as any;
        if (ee?.isNoteOnly) continue;
        const pkK = getPkNum(k);
        if (pkK == null) continue;
        idxPts.push(k);
      }

      // 2) Construire les segments entre points successifs valides
      for (let j = 0; j < idxPts.length - 1; j++) {
        const k0 = idxPts[j];
        const k1 = idxPts[j + 1];

        const pk0 = getPkNum(k0);
        const pk1 = getPkNum(k1);
        if (pk0 == null || pk1 == null) continue;

        const dKm = Math.abs(pk1 - pk0);
        if (!Number.isFinite(dKm) || dKm <= 0) continue;

        // Vmax applicable : priorité au "début" du segment
        const v = getVmaxForIndex(k0) ?? getVmaxForIndex(k1) ?? 120;
        const w = dKm / v;

        segs.push({ idxTo: k1, w });
      }

      const W = segs.reduce((s, it) => s + it.w, 0);

      // fallback linéaire PK si W invalide
      if (!Number.isFinite(W) || W <= 0) {
        const denom = pkB - pkA;
        if (denom === 0) {
          lastAnchorIndex = i;
          continue;
        }

        for (let k = a + 1; k < i; k++) {
          const ee = rawEntries[k] as any;
          if (ee?.isNoteOnly) continue;
          if (out[k] != null) continue;

          const pkK = getPkNum(k);
          if (pkK == null) continue;

          let t = (pkK - pkA) / denom;
          t = clamp(t, 0, 1);

          const sk = secA + t * (secB - secA);
          const lo = Math.min(secA, secB);
          const hi = Math.max(secA, secB);
          out[k] = Math.round(clamp(sk, lo, hi));
        }

        lastAnchorIndex = i;
        continue;
      }

      // cumul pondéré
      let cum = 0;
      const cumByIndex = new Map<number, number>();
      for (const seg of segs) {
        cum += seg.w;
        cumByIndex.set(seg.idxTo, cum);
      }

      // remplissage
      for (let k = a + 1; k < i; k++) {
        const ee = rawEntries[k] as any;
        if (ee?.isNoteOnly) continue;
        if (out[k] != null) continue;

        const cumK = cumByIndex.get(k);
        if (cumK == null) continue;

        const t = clamp(cumK / W, 0, 1);
        const sk = secA + t * (secB - secA);
        const lo = Math.min(secA, secB);
        const hi = Math.max(secA, secB);
        out[k] = Math.round(clamp(sk, lo, hi));
      }

      lastAnchorIndex = i;
    }

    // Si certaines cases restent null (avant la première ancre), on laisse null.
    return out;
  }, [rawEntries, heuresDetectees, codesCParHeure, firstNonNoteIndex, lastNonNoteIndex]);

  // Heures théoriques par ligne en MINUTES FLOTTANTES (= précision SECONDE) :
  // secondes/60 si dispo (toujours calculé maintenant), sinon repli sur la version
  // minutes arrondie. C'est la référence à utiliser pour la LOCALISATION horaire
  // (interpolation du scroll) afin d'éviter les à-coups d'arrondi à la minute.
  const horaTheoMinFloatByIndex = useMemo(() => {
    const out: Array<number | null> = new Array(rawEntries.length).fill(null);
    for (let i = 0; i < rawEntries.length; i++) {
      const sec = horaTheoSecondsByIndex[i];
      if (typeof sec === "number" && Number.isFinite(sec)) {
        out[i] = sec / 60;
      } else {
        const m = horaTheoMinutesByIndex[i];
        out[i] = typeof m === "number" && Number.isFinite(m) ? m : null;
      }
    }
    return out;
  }, [horaTheoSecondsByIndex, horaTheoMinutesByIndex, rawEntries]);

  // #19 — LOG du barème THÉORIQUE calculé par l'app (heures intermédiaires par
  // ligne), pour pouvoir comparer hors-ligne « réel (GPS) vs calculé » sans avoir
  // à rejouer/recalculer. `min` = horaTheoMinutesByIndex (réf. du scroll horaire,
  // toujours dispo) ; `sec` = horaTheoSecondsByIndex (précis, pondéré Vmax, dispo
  // en mode test). Émis quand le calcul change OU à l'activation du mode test ;
  // `logTestEvent` est un no-op si l'enregistrement n'est pas actif → sans risque.
  useEffect(() => {
    const mins = horaTheoMinutesByIndex;
    if (!mins || mins.length === 0) return;
    const rows: Array<{ i: number; pk: any; dep: any; min: number; sec: number | null }> = [];
    for (let i = 0; i < rawEntries.length; i++) {
      const min = mins[i];
      if (typeof min !== "number") continue;
      const e = rawEntries[i] as any;
      const sec = horaTheoSecondsByIndex[i];
      rows.push({
        i,
        pk: e?.pk ?? null,
        dep: e?.dependencia ?? null,
        min,
        sec: typeof sec === "number" ? sec : null,
      });
    }
    if (rows.length === 0) return;
    logTestEvent("ft:theo-schedule", { trainNumber, count: rows.length, rows });
  }, [horaTheoMinutesByIndex, horaTheoSecondsByIndex, testModeEnabled, trainNumber, rawEntries]);


  // ⚠️ 15/08 — Les cinq jeux « segment déjà imprimé » ont DISPARU avec la
  // refonte du scroll intelligent. Ils servaient à n'écrire qu'une fois par
  // segment la valeur relocalisée, et ne pouvaient donc pas être justes : leur
  // remplissage dépendait de l'ORDRE de parcours des lignes, alors que la ligne
  // à retenir dépendait, elle, de la zone visible. Le rendu ne décide plus rien
  // en la matière — les valeurs sont portées par la couche en surimpression.
  //
  // Gestion RC (les barres restent portées par les lignes, pas les valeurs)
  let rcCurrentSegmentId = 0;

  // Gestion Radio (idem : seules les barres subsistent dans le tableau)
  let radioCurrentSegmentId = 0;

  // Debug : index de ligne visuelle (toutes les <tr> rendues)
  let renderedRowIndex = 0;

  // CSV : état "zone ouverte" entre un bottom et un top
  let csvZoneOpen = false;
  // compteur des VRAIES lignes principales (<tr className="ft-row-main">)
  let mainRowCounter = 0;

  const arrivalEvents: { arrivalMin: number; rowIndex: number }[] = [];
  const departureOnlyRows: { rowIndex: number }[] = [];

  // Gestion des clics sur le corps de la FT :
  // - en mode horaire actif : sélection de la ligne la plus proche => Standby
  // - en standby : même mécanique, clic près d'une autre ligne => changement de sélection
  // - la sortie du standby se fait uniquement via le bouton Play
  rawEntriesRef.current = rawEntries;
  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // En mode GPS, le clic sur la fiche train ne doit jamais déclencher Standby / recalage
    if (referenceModeRef.current === "GPS") {
      return;
    }

    const container = e.currentTarget;
    const clickY = e.clientY;

const isStandby =
  autoScrollEnabledRef.current === true &&
  selectedRowIndex !== null &&
  (standbyLockedRowRef.current !== null ||
    recalibrateFromRowRef.current !== null);

    const mainRows =
      container.querySelectorAll<HTMLTableRowElement>("tr.ft-row-main");
    if (!mainRows.length) return;

    let bestRow: HTMLTableRowElement | null = null;
    let bestIndex = -1;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let idx = 0; idx < mainRows.length; idx++) {
      const tr = mainRows[idx];

      // On ne considère que les lignes "calibrables" : horaire + établissement.
      //
      // ⚠️ CORRIGÉ le 13/08 — on lit la DONNÉE, plus le DOM.
      // Ce test lisait l'heure dans `td:nth-child(6)`, colonne codée en dur. Avec
      // la mise en page 2026 (Bloc, Vmax, KM, Établissements, Arr, Pass, Dép,
      // Radio, ↗), la 6e colonne est devenue « Pass ». Une gare d'ARRÊT a donc
      // ses heures en 5 et 7 et une 6e colonne VIDE : elle était jugée non
      // calibrable, tandis qu'un point de passage restait sélectionnable.
      // Constaté en ligne le 13/08 : impossible de poser le standby sur Gérone
      // ni sur Figueres, le clic glissait sur la ligne de passage suivante.
      // Passer par la donnée rend ce test insensible à l'ordre des colonnes.
      const rowAttr = tr.getAttribute("data-ft-row");
      const entryIdx = rowAttr ? parseInt(rowAttr, 10) : -1;
      const rowEntry = entryIdx >= 0 ? rawEntries[entryIdx] : undefined;
      if (!rowEntry) continue;

      // `resolveHoraForRowIndex` porte déjà la règle « départ, sinon passage,
      // sinon arrivée » ET le repli sur les heures France (RFN/LFP).
      const horaText = resolveHoraForRowIndex(entryIdx);
      const depText = (rowEntry.dependencia ?? "").toString().trim();

      if (!horaText || !depText) {
        continue;
      }

      const rect = tr.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      const dist = Math.abs(clickY - centerY);
      if (dist < bestDist) {
        bestDist = dist;
        bestRow = tr;
        bestIndex = idx;
      }
    }

    // Aucune ligne "valide" (avec horaire + dependencia) trouvée à proximité
    if (!bestRow) {
      return;
    }

    const dataIndexAttr = bestRow.getAttribute("data-ft-row");
    const rowIndex = dataIndexAttr ? parseInt(dataIndexAttr, 10) : bestIndex;

    if (!Number.isFinite(rowIndex)) {
      return;
    }

    // ✅ En standby : même mécanique que pour l'entrée initiale
    // On prend la ligne la plus proche, mais sans relancer le mode horaire
if (isStandby) {
  if (selectedRowIndex === rowIndex) {
    setActiveRowIndex(rowIndex);
    recalibrateFromRowRef.current = rowIndex;
    standbyLockedRowRef.current = rowIndex;
    forceRealignOnResumeRef.current = true;

    logTestEvent("ui:standby:resume-request", {
      rowIndex,
      hora: resolveHoraForRowIndex(rowIndex) || null,
      pk: rawEntries[rowIndex]?.pk ?? null,
      dependencia: rawEntries[rowIndex]?.dependencia ?? null,
      source: "ft:body-click-selected-row",
    });

    window.dispatchEvent(
      new CustomEvent("ft:auto-scroll-change", {
        detail: {
          enabled: true,
          standby: false,
          source: "ft:body-click-selected-row",
        },
      })
    );

    return;
  }

      setSelectedRowIndex(rowIndex);
      setActiveRowIndex(rowIndex);
      recalibrateFromRowRef.current = rowIndex;
      standbyLockedRowRef.current = rowIndex;

      logTestEvent("ui:standby:move-selection", {
        rowIndex,
        hora: resolveHoraForRowIndex(rowIndex) || null,
        pk: rawEntries[rowIndex]?.pk ?? null,
        dependencia: rawEntries[rowIndex]?.dependencia ?? null,
        source: "ft:body-click-nearest",
      });

      return;
    }

    // Si on n'est pas en auto-scroll (avant Play ou en pause normale), on ne fait rien
    if (!autoScrollEnabled) {
      return;
    }

    // Entrée initiale en standby
    setSelectedRowIndex(rowIndex);
    setActiveRowIndex(rowIndex);
    recalibrateFromRowRef.current = rowIndex;
    standbyLockedRowRef.current = rowIndex;

    logTestEvent("ui:standby:enter", {
      rowIndex,
      hora: resolveHoraForRowIndex(rowIndex) || null,
      pk: rawEntries[rowIndex]?.pk ?? null,
      dependencia: rawEntries[rowIndex]?.dependencia ?? null,
      autoScrollWasEnabled: autoScrollEnabled,
      source: "ft:body-click-nearest",
    });

    inStandbyRef.current = true;   // stand-by manuel : position gelée sur place
    window.dispatchEvent(
  new CustomEvent("lim:hourly-mode", {
    // SEULE entree manuelle des quatre : le conducteur a choisi la ligne.
    detail: { enabled: true, standby: true, origine: "manuel" },
  })
);

  };

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];

    const isSelected = selectedRowIndex === i;

    if (entry.isNoteOnly) {
      continue;
    }

    // #25 : index de CETTE ligne principale (i peut être incrémenté plus bas
    // quand on consomme une ligne note) → on le fige pour la ligne d'espacement.
    const rowMainIndex = i;

    const ltvNoteLines = ltvNotesByRowIndex.get(i) ?? [];

    const nextEntry = rawEntries[i + 1];
    const hasNoteAfter = nextEntry && nextEntry.isNoteOnly === true;

    // Trains IMPAIRS : la remarque rouge (ligne noteOnly) située JUSTE AVANT cette
    // ligne principale lui est associée → on la fusionne avec l'heure d'arrivée de
    // CETTE station, sur une seule ligne au-dessus (cf. bloc plus bas).
    const prevEntry = i > 0 ? rawEntries[i - 1] : undefined;
    const hasNoteBefore = !!prevEntry && prevEntry.isNoteOnly === true;

    // ── PLACEMENT DES NOTES (champ `position` du format 2026) ─────────────────
    // Ce qui « colle » une note à un PK, c'est l'ABSENCE d'espacement entre eux :
    // l'espacement (`ft-scale-gap`) est toujours posé juste après la ligne
    // principale. Mesuré à l'écran le 12/08 sur 9705 (impair) et 38510 (pair).
    //
    // Le tableau est TOUJOURS affiché en PK croissants, mais un train PAIR le
    // remonte (il circule en PK décroissants). D'où l'inversion des voisins :
    //
    //                        PK SUIVANT dans la marche   PK PRÉCÉDENT
    //   Train IMPAIR (descend)   ligne du dessous (i)      ligne du dessus
    //   Train PAIR   (remonte)   ligne du dessus           ligne du dessous
    //
    // "au-dessus"  = collée au PK SUIVANT   → comportement historique (juin).
    // "en-dessous" = collée au PK PRÉCÉDENT → colle à l'AUTRE voisin.
    const notePosOf = (e: FTEntry | undefined): "au-dessus" | "en-dessous" =>
      (e as any)?.notePosition === "en-dessous" ? "en-dessous" : "au-dessus";

    // Fond pêche de la LIGNE DE TEXTE : SUPPRIMÉ pour toutes les notes
    // (décision 12/08). C'est désormais la BANDE kilométrique qui porte le
    // surlignage — les deux coexistaient, et le fond de ligne débordait en plus
    // sur la colonne Vmax que la bande excluait volontairement.
    // Seule exception, en SECOURS : une note marquée `surligne` dont
    // l'intervalle est illisible ou absent n'aurait aucune bande, donc plus
    // aucune marque. On lui laisse alors son fond de ligne.
    const noteRowBg = (e: FTEntry | undefined): string =>
      (e as any)?.noteSurligne && typeof (e as any)?.noteZoneFrom !== "number"
        ? " ft-note-surligne"
        : "";

    // ⚠️ Une note qui porte une ZONE kilométrique n'est PLUS une ligne du
    // tableau : elle est positionnée en surcouche, en haut de sa zone
    // (décision 12/08). C'est la zone qui commande, pas `position`. Les règles
    // de créneau ci-dessous ne concernent donc plus que les notes SANS zone.
    const noteHasZone = (e: FTEntry | undefined): boolean =>
      typeof (e as any)?.noteZoneFrom === "number";

    // ⚠️ SIMPLIFIÉ le 12/08 : depuis la suppression du `.reverse()`, l'ordre du
    // tableau est TOUJOURS celui de la marche, dans les deux sens. La distinction
    // impair/pair qui compensait l'inversion n'a donc plus lieu d'être — et
    // `noteBeforeIsNext`, qui ne servait qu'au cas inversé, ne se produit plus.
    //
    // Note rendue AVANT la ligne principale i (donc collée à elle : l'espacement
    // du segment précédent est au-dessus d'elle).
    const noteBeforeIsPrev =
      hasNoteBefore &&
      !noteHasZone(prevEntry) &&
      notePosOf(prevEntry) === "au-dessus";
    const noteBeforeIsNext = false;

    // Note rendue APRÈS la ligne principale i mais AVANT son espacement, donc
    // collée à CETTE ligne.
    const noteStuckBelow =
      !!hasNoteAfter &&
      !noteHasZone(nextEntry) &&
      notePosOf(nextEntry) === "en-dessous"
        ? (nextEntry as FTEntry)
        : null;

    const net = (entry as any).network as ("RFN" | "LFP" | "ADIF" | undefined);

const sitKm =
  entry.isNoteOnly
    ? ""
    : net === "RFN"
      ? ((entry as any).pk_rfn ?? "")
      : net === "LFP"
        ? ((entry as any).pk_lfp ?? "")
        : net === "ADIF"
          ? ((entry as any).pk_adif ?? entry.pk ?? "")
          : (entry.pk ?? "");

// PK AFFICHÉ (format 2026) : aux transitions de réseau, `pk_display` contient
// DEUX lignes — PK du réseau quitté puis PK du réseau entrant, dans l'ordre du
// sens de marche. Variable distincte de `sitKm`, qui reste une valeur unique
// utilisée par les recherches (horaire France) et les calculs.
const sitKmDisplay = entry.isNoteOnly ? "" : ((entry as any).pk_display ?? sitKm);

// FT France : lookup horaire (clé = PK affiché, mais en virgule comme dans ftFranceTimes)
const pkKey = (sitKm ?? "").toString().replace(".", ",");

// ⚠️ 13/08 — appariement PDF retiré : l'heure vient du normalisé, ligne par ligne.
const horaFromNormalized = horaFromEntry2026(entry);

// Heures France (si dispo) : lookup par n° de train + PK "à la française" (virgule)
const horaFrance =
  net === "RFN" || net === "LFP"
    ? getFtFranceHhmm(trainNumber, pkKey)
    : "";

const hora = horaFromNormalized || horaFrance;

    // (Format 2026) Les TROIS heures explicites de la ligne. Déclarées ici car
    // elles servent aussi bien à `arrivalEvents` (plus bas) qu'au surlignage
    // d'arrêt et au rendu des colonnes Arr / Pass / Dép.
    const arriveeCell = ((entry as any).arrivee ?? "") as string;
    const passageCell = ((entry as any).passage ?? "") as string;
    const departCell = ((entry as any).depart ?? "") as string;

    // (Migration 2026) TOUT le calcul de COM a été supprimé ici : durée d'arrêt
    // du normalisé, repli sur les codes C extraits du PDF, **liste de gares
    // voyageurs codée en dur** (BARCELONA SANTS / LA SAGRERA AV / GIRONA /
    // FIGUERES-VILAFANT) et détection origine/terminus par position. L'arrivée
    // est désormais une donnée directe (`arrivee`), et le surlignage d'arrêt
    // suit la règle 2026 — plus rien de tout ça n'est nécessaire.


    // (Migration 2026) Les colonnes TECN et CONC n'existent plus : les trois
    // colonnes horaires explicites (Arr / Pass / Dép) les remplacent.

    // (Format 2026) L'heure d'arrivée est une DONNÉE DIRECTE (`arrivee`), plus
    // un calcul `hora − com`. Conséquence voulue : le TERMINUS entre désormais
    // dans `arrivalEvents` — il porte une arrivée mais pas de durée d'arrêt,
    // donc l'ancienne règle l'excluait. Validé avec l'utilisateur le 11/08.
    const horaArrivee: string | null = arriveeCell.trim() !== "" ? arriveeCell.trim() : null;
    if (horaArrivee) {
      const arrMinutes = parseHoraToMinutes(horaArrivee);
      if (arrMinutes != null) {
        // Alimente : stand-by horaire à l'heure d'arrivée, rattachement d'un
        // arrêt GPS à la gare la plus proche, et calcul du delta à l'arrivée.
        arrivalEvents.push({
          arrivalMin: arrMinutes,
          rowIndex: i,
        });
      }
    } else if (departCell.trim() !== "" && parseHoraToMinutes(departCell.trim()) != null) {
      // Origine : une heure de depart, pas d'arrivee (cf. departureOnlyRowsRef).
      departureOnlyRows.push({ rowIndex: i });
    }

    const bloqueo = (entry as any).bloqueo ?? "";
    const bloqueoBar = (entry as any).bloqueo_bar ?? null;

    // Surlignage d'arrêt — RÈGLE 2026 : présence d'une arrivée et/ou d'un départ.
    // Elle remplace l'ancienne (reconnaissance de l'origine/destination PAR LEUR
    // NOM + test COM/TECN) et la couvre naturellement : l'origine n'a qu'un
    // départ, le terminus qu'une arrivée. Identique à l'éditeur
    // (`buildFtRows2026.ts` : `row.arrivee !== "" || row.depart !== ""`).
    const shouldHighlightRow =
      arriveeCell.trim() !== "" || departCell.trim() !== "";

    // 15/12 (livrets V3) — Type d'arrêt, AFFICHAGE SEULEMENT (le moteur garde
    // `departCell` comme référence). Technique seul → ligne verte. Mixte → la
    // ligne de la gare reste jaune et montre la FIN de l'arrêt commercial en
    // Dép ; une ligne verte sans PK est ajoutée juste dessous (cf. plus bas).
    const typeArret = (entry as any).typeArret as "technique" | "mixte" | undefined;
    const finCommercial = (((entry as any).finCommercial ?? "") as string).trim();
    const isMixteStop = shouldHighlightRow && typeArret === "mixte" && finCommercial !== "";
    const highlightClass = !shouldHighlightRow
      ? ""
      : typeArret === "technique"
        ? " ft-highlight-cell ft-highlight-green"
        : " ft-highlight-cell";
    const departShown = isMixteStop ? finCommercial : departCell;

    if (hora) {
      previousHoraForConc = hora;
    }

    // RC
    const isRcBreakpointHere =
      !!(entry as any).rc_bar && i !== firstNonNoteIndex;

    // avance dans les segments RC
    if (rcCurrentSegmentId === 0) {
      rcCurrentSegmentId = 1;
    } else if (isRcBreakpointHere) {
      rcCurrentSegmentId++;
    }

    // La VALEUR de rampe n'est plus écrite dans la cellule : elle est portée par
    // la couche en surimpression (cf. FT_LABEL_COLS). La cellule ne garde que la
    // barre de changement de segment.
    const showRcBar = isRcBreakpointHere && i !== rawEntries.length - 1;

// Colonne ETCS : la valeur brute n'est plus lue ici. Elle est désormais gérée
// par segments (etcsSegmentIndex / etcsValueBySeg), affichée une fois par zone
// avec barre au changement — comme Bloc / Radio / Rampe / Vmax.

    // --- Vitesse par segment ---
    const segId = speedSegmentIndex[i] ?? 0;
    const labelRowIndex =
      segId > 0 ? segmentLabelRowIndex.get(segId) ?? null : null;
    const speedInfo =
      segId > 0 ? segmentSpeed.get(segId) ?? null : null;

    const currentSpeedText =
      speedInfo && typeof speedInfo.v === "number"
        ? String(speedInfo.v)
        : "";

    const isLabelRow = labelRowIndex === i;

    // est-ce qu'il y a une barre de V sur CETTE ligne principale ?
    const isBreakpointRow =
      entry.pk &&
      breakpointsSet.has(entry.pk) &&
      entry.pk !== firstPk &&
      entry.pk !== lastPk;

    const showVBar = !!isBreakpointRow;

    if (
      !entry.isNoteOnly &&
      entry.pk &&
      ["805.5", "802.0", "799.7", "752.4"].includes(entry.pk)
    ) {
      console.log(
        "[VMAX ROW DEBUG]",
        JSON.stringify({
          i,
          pk: entry.pk,
          segId,
          labelRowIndex,
          isLabelRow,
          currentSpeedText,
          isBreakpointRow,
          showVBar,
        })
      );
    }

    // La VALEUR de Vmax est portée par la couche en surimpression. La cellule ne
    // garde que la barre de rupture et le surlignage orange des zones CSV.
    // ⚠️ Ne pas la réintroduire ici « pour le cas normal » : c'est précisément
    // cette coexistence d'un cas normal et d'un cas relocalisé qui produisait un
    // double affichage à la moindre erreur de plage.

    // --- Radio par segment (logique type VMAX) ---
    const isRadioBreakpointHere =
      !!(entry as any).radio_bar && i !== firstNonNoteIndex;

    if (radioCurrentSegmentId === 0) {
      radioCurrentSegmentId = 1;
    } else if (isRadioBreakpointHere) {
      radioCurrentSegmentId++;
    }

    // Valeur Radio portée par la couche. La ligne ne garde que sa barre.
    const segIdRadio = radioSegmentIndex[i] ?? 0;
    const labelRowIndexRadio =
      segIdRadio > 0 ? radioLabelRowIndex.get(segIdRadio) ?? null : null;
    const isLabelRowRadio = labelRowIndexRadio === i;

    // --- ETCS (format 2026) : même traitement que Radio ---
    const segIdEtcs = etcsSegmentIndex[i] ?? 0;
    const labelRowIndexEtcs =
      segIdEtcs > 0 ? etcsLabelRowIndex.get(segIdEtcs) ?? null : null;
    const isLabelRowEtcs = labelRowIndexEtcs === i;

    // Barre de séparation au changement de zone (jamais sur le 1er segment).
    const showEtcsBar = segIdEtcs > 1 && isLabelRowEtcs;

    // (Migration 2026) L'heure d'arrivée a maintenant sa PROPRE colonne `Arr`
    // sur la ligne de la station. L'affichage historique sur une ligne AU-DESSUS
    // — hérité de l'époque où il n'existait qu'une colonne `Hora` unique et où
    // l'arrivée devait être calculée (`hora − com`) — ferait donc doublon.
    // Désactivé ici : `shouldRenderArrivalSpacer` devient faux, donc la ligne
    // dédiée n'est plus créée du tout (pas de ligne vide résiduelle), et les
    // cellules `Arr` des lignes de remarque rouge restent vides.
    // ⚠️ `arrivalEvents` n'est PAS affecté : il est alimenté indépendamment et
    // continue de servir au « prochain arrêt » et à la détection d'arrêt.
    const showArrivalSpacer = false as boolean;

    // CSV : surlignage de la cellule V Max selon la classification calculée plus haut
    const highlightKind = csvHighlightByIndex[i];
    const isCsvStart = highlightKind === "bottom";
    const isCsvEnd = highlightKind === "top";

    // Important : la dernière ligne d'une zone doit être rendue en "full"
    // dès la ligne principale, sinon le bas manque visuellement.
    const mainRowHighlightKind =
      isCsvEnd ? "full" : highlightKind;

    let vmaxHighlightClass = "";

    const isLastDisplayedDataRow = i === lastNonNoteIndex;

    if (highlightKind === "full") {
      vmaxHighlightClass = " ft-v-csv-full";
    } else if (highlightKind === "top") {
      vmaxHighlightClass = isLastDisplayedDataRow
        ? " ft-v-csv-full"
        : " ft-v-csv-top";
    } else if (highlightKind === "bottom") {
      vmaxHighlightClass = " ft-v-csv-bottom";
    }

    if (["715.5", "714.7", "713.2"].includes(entry.pk ?? "")) {
      console.log(
        "[CSV GIRONA MAIN FT]",
        JSON.stringify({
          pk: entry.pk ?? "",
          highlightKind,
          vmaxHighlightClass,
          showVBar,
        })
      );
    }

    if (["629.4", "627.7", "626.7", "624.3"].includes(entry.pk ?? "")) {
      console.log(
        "[CSV LA SAGRERA MAIN FT]",
        JSON.stringify({
          i,
          pk: entry.pk ?? "",
          dependencia: entry.dependencia ?? "",
          note: !!entry.isNoteOnly,
          csv: !!entry.csv,
          highlightKind,
          isCsvStart,
          isCsvEnd,
          mainRowHighlightKind,
          vmaxHighlightClass,
          showVBar,
          hasNoteAfter,
          nextPk: rawEntries[i + 1]?.pk ?? "",
          nextIsNoteOnly: !!rawEntries[i + 1]?.isNoteOnly,
          nextDependencia: rawEntries[i + 1]?.dependencia ?? "",
        })
      );
    }

    // 1) INTERLIGNES (remarque rouge + heure d'arrivée) AVANT la ligne principale
    //    - Trains PAIRS : remarque rouge + heure d'arrivée sur la même ligne, puis heure de départ (ligne principale)
    //    - Autres cas   : heure d'arrivée seule au-dessus de la ligne principale (comportement inchangé)
    const shouldRenderArrivalSpacer =
      showArrivalSpacer &&
      !(hasNoteAfter && i < rawEntries.length - 1);

    if (noteBeforeIsNext && i < rawEntries.length - 1) {
      // 👇 Remarque rouge (ligne noteOnly) en premier pour les trains PAIRS
      const vmaxClassForNote = csvZoneOpen ? " ft-v-csv-full" : "";

      rows.push(
        <tr className="ft-row-inter" key={`note-before-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          {/* Surlignage pêche des notes (champ `surligne` du 2026) : Vmax + KM +
              Établissements, comme dans l'export PDF de l'éditeur. */}
          <td
            className={
              "ft-td ft-v-cell" + vmaxClassForNote +
              noteRowBg(nextEntry)
            }
          >
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className={"ft-td" + noteRowBg(nextEntry)} />

          <td className={"ft-td" + noteRowBg(nextEntry)}>
            {renderDependenciaCell(nextEntry as FTEntry)}
          </td>

          {/* Arr — heure d'arrivée sur la même ligne que les remarques rouges */}
          <td className="ft-td ft-hora-cell">
            {showArrivalSpacer && horaArrivee && (
              <span className="ft-hora-arrivee">{horaArrivee}</span>
            )}
          </td>

          {/* Pass / Dép / Radio vides */}
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    } else if (noteBeforeIsPrev) {
      // 👇 Note rendue au-dessus de CETTE ligne principale, à laquelle elle est
      //    donc collée. Couvre deux cas : train IMPAIR + "au-dessus" (la note
      //    précède la ligne dans le tableau), et train PAIR + "en-dessous" (le
      //    tableau étant remonté, le PK précédent de la marche est en dessous).
      //    Remarque rouge (prevEntry, ligne noteOnly juste au-dessus)
      //    + heure d'arrivée de CETTE station, FUSIONNÉES sur une seule ligne au-dessus
      //    de la ligne principale (comme le PDF de l'éditeur). Vaut aussi hors mise à
      //    l'échelle. La note (i-1) est sautée dans sa propre itération via `continue`,
      //    et n'est plus rendue après la ligne précédente (ancien bloc note-after retiré).
      const vmaxClassForNoteBeforeOdd = csvZoneOpen ? " ft-v-csv-full" : "";

      rows.push(
        <tr className="ft-row-inter" key={`note-before-odd-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          {/* Surlignage pêche des notes (champ `surligne` du 2026) */}
          <td
            className={
              "ft-td ft-v-cell" + vmaxClassForNoteBeforeOdd +
              noteRowBg(prevEntry)
            }
          >
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className={"ft-td" + noteRowBg(prevEntry)} />

          <td className={"ft-td" + noteRowBg(prevEntry)}>
            {renderDependenciaCell(prevEntry as FTEntry)}
          </td>

          {/* Arr — heure d'arrivée sur la même ligne que la remarque rouge */}
          <td className="ft-td ft-hora-cell">
            {showArrivalSpacer && horaArrivee && (
              <span className="ft-hora-arrivee">{horaArrivee}</span>
            )}
          </td>

          {/* Pass / Dép / Radio vides */}
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    } else if (shouldRenderArrivalSpacer) {
      // Cas général (IMPAIR ou sans remarque rouge) : heure d'arrivée seule au-dessus de la ligne principale
      const vmaxClassForArrival = csvZoneOpen ? " ft-v-csv-full" : "";

      rows.push(
        <tr className="ft-row-spacer" key={`arrival-${i}`}>
          <td className="ft-td"></td>

          <td className={"ft-td ft-v-cell" + vmaxClassForArrival}>
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className="ft-td" />
          <td className="ft-td" />

          {/* Arr */}
          <td className="ft-td ft-hora-cell">
            <span className="ft-hora-arrivee">{horaArrivee}</span>
          </td>

          {/* Pass / Dép / Radio vides */}
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );

      renderedRowIndex++;
    }

    // 3) LIGNE PRINCIPALE (toujours) — hauteur NATURELLE.
    //    La mise à l'échelle #25 ne touche plus la ligne principale : l'espace
    //    proportionnel est ajouté par segment via la ligne `ft-scale-gap`
    //    (cf. effet de mesure plus haut). Les lignes principales gardent donc
    //    leur hauteur de contenu → le surlignage jaune colle au texte tout seul.
    rows.push(
      <tr
        className={
          "ft-row-main" +
          // (`ft-row-visible` retiré le 15/08 : marque posée à chaque
          // changement de plage visible, sans la moindre règle CSS en face.)
          (isSelected ? " ft-row-selected" : "") +
          // Marque posée depuis la DONNÉE : le cadre rouge de sélection doit
          // englober la colonne Dép uniquement quand elle porte une heure
          // (demandé le 13/08). Le CSS seul ne sait pas tester ça proprement.
          (departCell.trim() !== "" ? " ft-has-depart" : "")
        }
        key={`main-${i}`}
        data-ft-row={i}
onClick={undefined}

      >
        {(() => {
         // 0) Barre de séparation Bloqueo
if (bloqueoBarRows.has(i)) {
  return (
    <td className="ft-td" style={{ position: "relative" }}>
      <div
        style={{
          height: 2,

width: "calc(100% + 2px)",
left: -1,
right: -1,

          borderRadius: 0,
          background: "currentColor",
          opacity: 1,

          position: "absolute",
          top: "50%",
          transform: "translateY(-50%)",
        }}
      />
    </td>
  );
}
          // 1) Hors barre, la cellule Bloc est VIDE : sa valeur est posée par la
          // couche en surimpression du scroll intelligent.
          return <td className="ft-td"></td>;
        })()}

        <td className={"ft-td ft-v-cell" + vmaxHighlightClass}>
          {/* Vmax vide : valeur portée par la couche. Le `ft-v-inner` reste, il
              tient la hauteur de la cellule et sert d'ancre au surlignage. */}
          <div className="ft-v-inner">&nbsp;</div>
          {showVBar && <div className="ft-v-bar" />}
        </td>

        <td className="ft-td" style={{ position: "relative", textAlign: "center" }}>
          {/* 18/12 — enveloppe `.ft-km-val` : en PORTRAIT, le PK est centré sur la
              seule partie KM (à droite de la bande LTV dessinée), cf. CSS. */}
          <div className="ft-km-val">{sitKmDisplay}</div>

          {testModeEnabled && activeRowIndex === i && (
            <span
              aria-hidden
              style={{
                position: "absolute",
                left: 4,
                top: "50%",
                transform: "translateY(-50%)",
                width: 0,
                height: 0,
                borderTop: "6px solid transparent",
                borderBottom: "6px solid transparent",
                borderLeft: "10px solid #2563eb",
                pointerEvents: "none",
              }}
            />
          )}
        </td>
        {/* Dependencia (surlignable) */}
        <td
          className={
            "ft-td" + highlightClass
          }
        >
          {renderDependenciaCell(entry)}
        </td>

        {/* Arr (surlignable) — arrivée, donnée DIRECTE en 2026 (plus de hora − com) */}
        <td
          className={
            "ft-td ft-hora-main" +
            highlightClass
          }
        >
          {arriveeCell ? <span className="ft-hora-depart">{arriveeCell}</span> : null}
        </td>

        {/* Pass — heure de passage (train sans arrêt). Porte aussi l'heure
            théorique du mode test, qui n'est pas une donnée du normalisé. */}
        <td
          className={
            "ft-td ft-hora-main" +
            highlightClass
          }
        >
          {passageCell ? (
            <span className="ft-hora-depart">{passageCell}</span>
          ) : testModeEnabled && typeof horaTheoSecondsByIndex[i] === "number" ? (
            <span className="ft-hora-theo">
              {(() => {
                const sec = horaTheoSecondsByIndex[i] as number
                const minutesInDay = 24 * 60 * 60
                let t = sec % minutesInDay
                if (t < 0) t += minutesInDay
                const hh = Math.floor(t / 3600)
                const mm = Math.floor((t % 3600) / 60)
                const ss = Math.floor(t % 60)
                const pad = (n: number) => n.toString().padStart(2, "0")
                return `${pad(hh)}:${pad(mm)}:${pad(ss)}`
              })()}
            </span>
          ) : null}

        </td>

        {/* Dép (surlignable) — remplace les anciennes colonnes Técn et Conc */}
        <td
          className={
            "ft-td ft-hora-main" +
            highlightClass
          }
        >
          {departShown ? <span className="ft-hora-depart">{departShown}</span> : null}
        </td>

        <td className="ft-td" style={{ position: "relative" }}>
          {/* Radio : plus que la barre de changement de segment. La valeur est
              posée par la couche en surimpression. */}
          {segIdRadio > 1 && isLabelRowRadio && (
            <div
              style={{
                height: 2,
                width: "calc(100% + 2px)",
                left: -1,
                right: -1,
                borderRadius: 0,
                background: "currentColor",
                opacity: 1,
                position: "absolute",
                top: "50%",
                transform: "translateY(-50%)",
              }}
            />
          )}
        </td>

        <td className="ft-td ft-rc-cell" id={`rc-cell-${i}`}>
          {showRcBar ? (
            <div className="ft-rc-bar" />
          ) : (
            /* Rampe : valeur portée par la couche, le div tient la hauteur. */
            <div className="ft-rc-value">&nbsp;</div>
          )}
        </td>

        {/* ETCS (format 2026) : plus de répétition ligne à ligne — valeur affichée
            une seule fois par zone, avec barre de séparation au changement.
            Même rendu que la colonne Radio. */}
        <td className="ft-td ft-td-nivel" style={{ position: "relative" }}>
          {/* ETCS : barre seule, valeur portée par la couche. */}
          {showEtcsBar && (
            <div
              style={{
                height: 2,
                width: "calc(100% + 2px)",
                left: -1,
                right: -1,
                borderRadius: 0,
                background: "currentColor",
                opacity: 1,
                position: "absolute",
                top: "50%",
                transform: "translateY(-50%)",
              }}
            />
          )}
        </td>
      </tr>
    );

    // 15/12 (livrets V3) — Arrêt MIXTE : ligne verte de la partie technique,
    // collée sous la ligne de la gare. Sans PK et sans `data-ft-row` : purement
    // visuelle, comme les lignes de remarques (aucun effet sur le défilement ni
    // sur le calage). Arr = fin de l'arrêt commercial, Dép = départ de référence.
    if (isMixteStop) {
      const vmaxClassForTech = csvZoneOpen ? " ft-v-csv-full" : "";
      const green = " ft-highlight-cell ft-highlight-green";
      rows.push(
        <tr className="ft-row-inter ft-row-stop-tech" key={`stop-tech-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          <td className={"ft-td ft-v-cell" + vmaxClassForTech}>
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className="ft-td" />

          <td className={"ft-td" + green}>
            <div className="ft-dependencia-cell">
              {/* Texte du livret V3, en espagnol — NE PAS traduire (18/12). */}
              {`Fin de la parada comercial ${finCommercial} - Parada técnica`}
            </div>
          </td>

          <td className={"ft-td ft-hora-main" + green}>
            <span className="ft-hora-depart">{finCommercial}</span>
          </td>
          <td className={"ft-td ft-hora-main" + green} />
          <td className={"ft-td ft-hora-main" + green}>
            {departCell ? <span className="ft-hora-depart">{departCell}</span> : null}
          </td>

          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    }

    // Note "en-dessous" d'un train IMPAIR : collée à CETTE ligne principale, donc
    // rendue ICI — après elle mais AVANT l'espacement du segment. C'est le seul
    // cas qui exige ce créneau : dans les trois autres (cf. `notePosOf` plus
    // haut), la ligne cible se trouve sous la note et le créneau "avant la ligne
    // principale" suffit.
    if (noteStuckBelow) {
      const vmaxClassForNoteBelow = csvZoneOpen ? " ft-v-csv-full" : "";
      const surl = noteRowBg(noteStuckBelow);

      rows.push(
        <tr className="ft-row-inter" key={`note-stuck-below-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          <td className={"ft-td ft-v-cell" + vmaxClassForNoteBelow + surl}>
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className={"ft-td" + surl} />

          <td className={"ft-td" + surl}>
            {renderDependenciaCell(noteStuckBelow)}
          </td>

          {/* Aucune heure ici : l'heure d'arrivée appartient au PK SUIVANT, pas
              à cette ligne-ci sous laquelle la note vient se coller. */}
          <td className="ft-td ft-hora-cell" />

          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    }

    // #25 : ligne d'espacement du segment, posée JUSTE APRÈS la ligne principale
    // A (et AVANT ses lignes intermédiaires : LTV orange, remarques rouges, heure
    // d'arrivée du PK suivant). Ainsi ces intermédiaires restent collées au PK
    // SUIVANT (B), pas séparées de lui par l'espace. La mesure (gaps à 0) et le
    // total restent identiques : seul l'emplacement de l'espace vide change.
    // #25/① : l'espacement doit prolonger le surlignage orange de la colonne V Max
    // s'il est dans une zone de vitesse ouverte. `csvZoneOpen` n'est mis à jour
    // qu'APRÈS ce push → on prédit l'état qui s'appliquera (bottom ouvre, top ferme,
    // sinon inchangé), comme la ligne de vitesse intermédiaire du même segment.
    const gapZoneOpen = isCsvStart ? true : isCsvEnd ? false : csvZoneOpen;
    rows.push(
      <tr
        className="ft-scale-gap"
        data-scale-gap={rowMainIndex}
        key={`scale-gap-${rowMainIndex}`}
      >
        {/* 10 cellules (= colonnes de la FT, format 2026 : 4 colonnes horaires
            remplacées par 3) pour que les bordures VERTICALES continuent à
            travers l'espace. La hauteur est posée sur la 1re par l'effet de
            mesure ; les autres s'alignent. La 2e cellule (Vmax) reçoit l'orange
            si zone ouverte. */}
        {/* ⚠️ 14/08 (RETIRÉ le 15/08) — L'espacement portait lui-même le Bloc, la
            Vmax et la rampe quand AUCUNE ligne principale n'était à l'écran, via
            un contenu collant (`ft-gap-sticky`). C'était le rattrapage du cas où
            un intervalle dépasse la hauteur du viewport : il n'existait plus
            aucune ligne d'accueil. La couche en surimpression n'a pas besoin de
            ligne du tout — un espacement de trois écrans de haut porte son
            étiquette comme n'importe quel autre segment. */}
        {Array.from({ length: 10 }).map((_, ci) => (
          <td
            key={ci}
            className={
              "ft-td ft-scale-gap-cell" +
              (ci === 1
                ? " ft-v-cell" + (gapZoneOpen ? " ft-v-csv-full" : "")
                : "")
            }
          />
        ))}
      </tr>
    );

    // LIGNE INTERMÉDIAIRE POUR LES LTV ORANGE SOUS LA LIGNE PRINCIPALE
    if (ltvNoteLines.length > 0) {
const vmaxClassForLtv =
  highlightKind === "bottom" || highlightKind === "full"
    ? " ft-v-csv-full"
    : "";

      rows.push(
        <tr className="ft-row-inter ft-row-ltv-note" key={`ltv-note-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          <td className={"ft-td ft-v-cell" + vmaxClassForLtv}>
            <div className="ft-v-inner text-center"></div>
          </td>

          <td className="ft-td" />

          <td className="ft-td">
            <div className="ft-dependencia-cell">
              {ltvNoteLines.map((line, idx) => (
                <div
                  key={`ltv-${idx}`}
                  style={{ cursor: "pointer" }}
                  title="Voir cette LTV dans le tableau (recliquer pour replier)"
                  onClick={() => onLtvZoneClick(infosLtvFolded, ltvZoneFocusRef, line.pkA, line.pkB)}
                >
                  {renderLtvNoteLine(line.text)}
                </div>
              ))}
            </div>
          </td>

          {/* Arr / Pass / Dép / Radio vides */}
          <td className="ft-td ft-hora-cell" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td" />
          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    }

    // ✅ IMPORTANT : on compte cette vraie ligne principale
    mainRowCounter++;

    // Mise à jour de l'état de zone CSV après la ligne principale :
    // - bottom  => on ouvre la zone (les lignes suivantes seront "full")
    // - top     => on ferme la zone (les lignes suivantes sont hors zone)
    if (isCsvStart) {
      csvZoneOpen = true;
    } else if (isCsvEnd) {
      csvZoneOpen = false;
    }

    // Vérifier si c'est la dernière ligne d'une zone CSV
    if (isCsvEnd) {
      // Si c'est la dernière ligne à surligner, on étend le surlignage à toute la ligne
      csvHighlightByIndex[i] = "full";
    }

    // 3) LIGNE INTERMÉDIAIRE POUR LA VITESSE / RADIO (sous la ligne principale)
    //
    // Elle n'a jamais eu d'autre raison d'être que de porter une valeur que la
    // ligne principale ne pouvait pas afficher : la Vmax d'un segment ouvert par
    // une barre (le texte se serait retrouvé barré) et la Radio d'un segment ≥ 2
    // (idem). La couche en surimpression pose ces valeurs elle-même, sous la
    // barre. La ligne ne sert donc plus qu'à aérer — cf.
    // FT_SUPPRIMER_LIGNES_INTERMEDIAIRES en tête de fichier.
    const ligneIntermediaireUtile =
      (isLabelRow && !!currentSpeedText && showVBar) ||
      (segIdRadio > 1 && isLabelRowRadio);

    if (!FT_SUPPRIMER_LIGNES_INTERMEDIAIRES && ligneIntermediaireUtile) {
      // Si la zone CSV est ouverte, cette ligne est "entre deux barres" => full
      const vmaxClassForSpeed = csvZoneOpen ? " ft-v-csv-full" : "";

      rows.push(
        <tr className="ft-row-spacer" key={`speed-radio-${i}`}>
          {(() => {
            renderedRowIndex++;
            return <td className="ft-td"></td>;
          })()}

          <td className={"ft-td ft-v-cell" + vmaxClassForSpeed}>
            <div className="ft-v-inner text-center">&nbsp;</div>
          </td>

          <td className="ft-td" />
          <td className="ft-td" />

          {/* Arr / Pass / Dép : pas d'heure sur une ligne intermédiaire */}
          <td className="ft-td ft-hora-cell" />
          <td className="ft-td" />
          <td className="ft-td" />

          <td className="ft-td" />

          <td className="ft-td ft-rc-cell" />
          <td className="ft-td ft-td-nivel" />
        </tr>
      );
    }

    // 4) (RETIRÉ) Ancien bloc « remarque rouge SOUS la ligne principale » pour les
    //    trains IMPAIRS : la remarque rouge est désormais rendue AU-DESSUS de la
    //    ligne SUIVANTE et fusionnée avec son heure d'arrivée (cf. bloc
    //    `note-before-odd` plus haut, via prevEntry/hasNoteBefore). La ligne
    //    noteOnly n'est donc plus consommée ici : elle est simplement sautée
    //    dans sa propre itération par le `continue` en tête de boucle.
  }

  // On expose la liste des heures d'arrivée calculées pour le moteur d'auto-scroll
  arrivalEventsRef.current = arrivalEvents;
  departureOnlyRowsRef.current = departureOnlyRows;

  //
  // ===== 7. RENDU FINAL ==============================================
  //

  return (
    <section className="ft-wrap h-full">
      <style>{`
        /* ===================== FT (Feuille de Train) ===================== */

        .ft-wrap {
          background: transparent;
          height: 100%;
          display: flex;
          flex-direction: column;
          min-height: 0;

        }

        /* Bordure-témoin du cadre défilant de la fiche (cf. FTScrolling) :
           visible = la fiche tient dans l'écran ; absente = elle déborde. */
        .ft-scroll-frame {
          border-bottom: 2px solid #000;
          box-sizing: border-box;
        }
        .dark .ft-scroll-frame {
          border-bottom-color: #fff;
        }

        .ft-scroll-x {
          width: 100%;
          height: 100%;
          max-height: 100%;
          display: flex;
          flex-direction: column;
          overflow-x: auto;
          overflow-y: hidden;
          -webkit-overflow-scrolling: touch;
        }

        .ft-body-scroll {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          -webkit-overflow-scrolling: touch;
          /* Repere des bandes de surlignage des notes (.ft-note-band), qui sont
             positionnees en absolu et defilent donc avec le contenu. */
          position: relative;
        }

        .ft-table {
          border-collapse: separate;
          border-spacing: 0;
          width: 100%;
          min-width: 700px;
          table-layout: fixed;
          border: 2px solid #000;
          background: #fff;
          color: #000;
          font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;
        }

        /* ⚠️ CORRIGÉ le 14/08 — largeurs pour DIX colonnes (format 2026 :
           Bloc, Vmax, KM, Établissements, Arr, Pass, Dép, Radio, ↗, ETCS).
           L'ancien bloc déclarait ONZE colonnes dont la somme faisait 100 % pour
           11 : les 10 réelles ne totalisaient que 96 % et le navigateur
           redistribuait le reste à sa façon — d'où les bordures de colonnes qui
           ne tombaient plus où les éléments positionnés en % les attendaient
           (indicateur de position décalé horizontalement, point 2 du 13/08).
           Harmonisation esthétique demandée le 14/08 : largeurs ÉGALES par
           groupes — Bloc = Vmax (9 %), Arr = Pass = Dép (6 %), et
           Radio = ↗ = ETCS (6 %). Somme exacte : 100 %. */
        .ft-table th:nth-child(1),
        .ft-table td:nth-child(1) { width: 9%; }

        .ft-table th:nth-child(2),
        .ft-table td:nth-child(2) { width: 9%; }

        /* ⚠️ 26/10 — prototype colonne LTV : +4 % à KM pris sur Établissements.
           La partie gauche de la cellule KM (fraction --ltv-ratio = 4 / 13,4)
           porte la colonne LTV dessinée ; les PK passent à droite. */
        .ft-table { --ltv-ratio: 0.2985; }

        .ft-table th:nth-child(3),
        .ft-table td:nth-child(3) { width: 13.4%; }
        .ft-table td:nth-child(3) { text-align: right; }

        .ft-table th:nth-child(4),
        .ft-table td:nth-child(4) { width: 32.6%; }

        .ft-th-km { padding: 0 !important; }
        .ft-th-km-inner { display: flex; align-items: stretch; }
        .ft-th-ltv {
          flex: 0 0 calc(var(--ltv-ratio) * 100%);
          border-right: 1px solid #000;
          font-size: 0.65rem;
          padding: 4px 0;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .ft-th-km-label { flex: 1; padding: 4px 6px; text-align: right; }

        .ft-table th:nth-child(5),
        .ft-table td:nth-child(5) { width: 6%; }

        .ft-table th:nth-child(6),
        .ft-table td:nth-child(6) { width: 6%; }

        .ft-table th:nth-child(7),
        .ft-table td:nth-child(7) { width: 6%; }

        .ft-table th:nth-child(8),
        .ft-table td:nth-child(8) { width: 6%; }

        .ft-table th:nth-child(9),
        .ft-table td:nth-child(9) { width: 6%; }

        .ft-table th:nth-child(10),
        .ft-table td:nth-child(10) { width: 6%; }

        /* ── PORTRAIT ───────────────────────────────────────────────────
           Re-budgetage des largeurs pour un ecran de ~785 px au lieu de
           ~1160. Les besoins sont mesures sur la DONNEE REELLE (98 lignes
           du normalise 2026) : bloc 5 car. max ("ETCS1"), vmax 3, KM 5,
           rampe 2, radio 1, ETCS 1, etablissement 29.
           Le seul debordement reel est celui des heures : "12:06" a 16 px
           en graisse 600, plus padding 4/6, demande ~58 px et n'en avait
           que 47. On le finance sur Bloc/Vmax/KM et sur les trois colonnes
           de droite, qui portent 1 a 2 caracteres dans 47 px.
           Etablissements n'est pas rognee, elle est meme elargie.
           Somme exacte : 100 %. AUCUN effet en paysage. */
        @media screen and (orientation: portrait) {
          :root:not([data-portrait-fige]) .ft-table th:nth-child(1),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(1)  { width: 7.5%; }   /* Bloc    59 px, besoin 56 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(2),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(2)  { width: 6%; }     /* Vmax    47 px, besoin 38 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(3),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(3)  { width: 11.5%; }  /* KM 59 px + colonne LTV 4 % (prototype 26/10) */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(4),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(4)  { width: 33%; }    /* Etabl. 259 px, besoin 244 (18/12 : -1,5 % pour Radio) */
          :root:not([data-portrait-fige]) .ft-table { --ltv-ratio: 0.3478; }            /* 4 / 11,5 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(5),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(5)  { width: 8.5%; }   /* Arr     67 px, besoin 58 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(6),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(6)  { width: 8.5%; }   /* Pass    67 px, besoin 58 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(7),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(7)  { width: 8.5%; }   /* Dep     67 px, besoin 58 */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(8),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(8)  { width: 6.5%; }   /* Radio   51 px : l'EN-TÊTE « Radio » coupait à 39 (18/12) */
          /* 18/12 — PK centré sur la partie KM seule, pas sur la bande LTV
             (sinon le 1er chiffre mordait sur la bande). Marge en % = fraction
             de la largeur de contenu de la cellule, comme --ltv-ratio. */
          :root:not([data-portrait-fige]) .ft-table .ft-km-val { margin-left: calc(var(--ltv-ratio) * 100%); }
          :root:not([data-portrait-fige]) .ft-table th:nth-child(9),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(9)  { width: 5%; }     /* rampe   39 px, 2 chiffres */
          :root:not([data-portrait-fige]) .ft-table th:nth-child(10),
          :root:not([data-portrait-fige]) .ft-table td:nth-child(10) { width: 5%; }     /* ETCS    39 px, pastille */
        }

        .dark .ft-table {
          border: 2px solid #fff;
          background: #000;
          color: #fff;
        }

        .ft-th {
          position: sticky;
          top: 0;
          z-index: 10;
          border: 2px solid #000;
          background: linear-gradient(180deg, #ffff00 0%, #fffda6 100%);
          color: #000;
          font-size: 0.8rem;
          line-height: 1.2;
          font-weight: 600;
          text-align: center;
          padding: 4px 6px;
          vertical-align: middle;
          white-space: nowrap;
        }

        .dark .ft-th {
          border: 2px solid #fff;
          background: rgba(234,179,8,0.4);
          color: #fff;
        }

        .ft-th-n {
          background: transparent !important;
          color: transparent !important;
          border-top: none !important;
          border-right: none !important;
          border-bottom: none !important;
          border-left: none !important;
        }
        .dark .ft-th-n {
          background: transparent !important;
          color: transparent !important;
          border-top: none !important;
          border-right: none !important;
          border-bottom: none !important;
          border-left: none !important;
        }

        .ft-table thead .ft-th {
          border-left: 2px solid #000;
          border-right: 2px solid #000;
        }

        .dark .ft-table thead .ft-th {
          border-left: 2px solid #fff;
          border-right: 2px solid #fff;
        }

        .ft-td {
          border-left: 1px solid #000;
          border-right: 1px solid #000;
          /* pointillés de débug retirés temporairement */
          background: #fff;
          color: #000;
          font-size: 16px;
          line-height: 1.2;
          font-weight: 600;
          text-align: center;
          padding: 4px 6px;
          vertical-align: middle;
        }
        .dark .ft-td {
          background: #000;
          color: #fff;
          border-left: 1px solid #fff;
          border-right: 1px solid #fff;
          /* pointillés de débug retirés temporairement */
        }

        .dark .ft-row-spacer .ft-td,
        .dark .ft-row-inter .ft-td {
          background: #000;
          color: #fff;
        }
        .dark .ft-highlight-cell {
          background: linear-gradient(180deg, #ffff00 0%, #fffda6 100%);
          color: #000;
        }

        /* Surlignage jaune (même esprit que InfoPanel) — inchangé hors échelle. */
        .ft-highlight-cell {
          background: linear-gradient(180deg, #ffff00 0%, #fffda6 100%);
        }

        /* 18/12 — Renvoi de bas de page en exposant après le nom (livret V3). */
        .ft-renvoi { font-size: 0.65em; font-weight: 700; margin-left: 3px; line-height: 0; }

        /* 15/12 (livrets V3) — Arrêt TECHNIQUE : même surlignage, en vert
           (mêmes teintes que l'éditeur et l'export PDF). */
        .ft-highlight-cell.ft-highlight-green,
        .dark .ft-highlight-cell.ft-highlight-green {
          background: linear-gradient(180deg, #86efac 0%, #bbf7d0 100%);
          color: #000;
        }

        /* #25 — Cellules de la ligne d'espacement proportionnel (hauteur posée en
           impératif par l'effet de mesure). On garde les bordures GAUCHE/DROITE
           héritées de .ft-td (les séparateurs de colonnes continuent à travers
           l'espace) ; on annule juste padding / interligne / contenu / hauteur. */
        .ft-scale-gap-cell {
          padding: 0;
          line-height: 0;
          font-size: 0;
          height: 0;
        }

        /* Surlignage spécifique V max (ancienne version, conservée au cas où) */
        .ft-v-highlight {
          background: #ffc000;
        }
        .dark .ft-v-highlight {
          background: #ffc000;
        }

        /* Préparation CSV : surlignage V max par demi-cellule */
        .ft-v-cell.ft-v-csv-full {
          background: #ffc000;
        }

        .ft-v-cell.ft-v-csv-top {
          background: linear-gradient(
            to bottom,
            #ffc000 0,
            #ffc000 50%,
            transparent 50%,
            transparent 100%
          );
        }

        .ft-v-cell.ft-v-csv-bottom {
          background: linear-gradient(
            to bottom,
            transparent 0,
            transparent 50%,
            #ffc000 50%,
            #ffc000 100%
          );
        }

        .dark .ft-v-cell.ft-v-csv-full {
          background: #ffc000;
        }
        .dark .ft-v-cell.ft-v-csv-top {
          background: linear-gradient(
            to bottom,
            #ffc000 0,
            #ffc000 50%,
            transparent 50%,
            transparent 100%
          );
        }
        .dark .ft-v-cell.ft-v-csv-bottom {
          background: linear-gradient(
            to bottom,
            transparent 0,
            transparent 50%,
            #ffc000 50%,
            #ffc000 100%
          );
        }

        /* Dark mode : garder le texte noir dans les Vmax surlignées */
        .dark .ft-v-cell.ft-v-csv-full,
        .dark .ft-v-cell.ft-v-csv-top,
        .dark .ft-v-cell.ft-v-csv-bottom {
          color: #000;
        }

        /* Surlignage jaune type InfoPanel */
        .ft-hl {
          background: linear-gradient(180deg,#ffff00 0%,#fffda6 100%);
        }

        .dark .ft-hl {
          background: linear-gradient(180deg,#ffff00 0%,#fffda6 100%);
        }

        .ft-table tbody tr:first-child .ft-td {
          border-top: 2px solid #000;
        }

        .dark .ft-table tbody tr:first-child .ft-td {
          border-top: 2px solid #fff;
        }

        .ft-table td:nth-child(4) {
          text-align: left;
        }
        .ft-table th:nth-child(4) {
          text-align: center;
        }

        /* Note surlignee (champ "surligne" du format 2026) : fond peche, meme
           teinte que l'export PDF de l'editeur (NOTE_BG #fbe2d5). */
        .ft-note-surligne {
          background-color: #fbe2d5;
        }

        /* Bande de surlignage GEOGRAPHIQUE d'une note (colonnes KM +
           Etablissements). Posee PAR-DESSUS le tableau : en mode multiply, le
           peche sur fond blanc redonne exactement #fbe2d5, et le texte noir
           reste noir. Le tableau garde donc ses bordures et son texte lisibles
           sans avoir a rendre les cellules transparentes. */
        .ft-note-band {
          position: absolute;
          background-color: #fbe2d5;
          mix-blend-mode: multiply;
          pointer-events: none;
          z-index: 2;
        }

        /* En sombre, multiply noircirait tout : on repasse en superposition
           normale a faible opacite, comme le fond des notes surlignees. */
        .dark .ft-note-band {
          background-color: rgba(251, 226, 213, 0.22);
          mix-blend-mode: normal;
        }

        /* Bande LTV : orange TRES pale, limitee a la colonne KM (les lignes de
           texte orange des LTV debordent de la zone et sont dans Etablissements).
           z-index 1, donc sous le peche des notes. Les zones sont fusionnees a la
           mesure : jamais deux bandes LTV superposees, la teinte reste uniforme. */
        /* ⚠️ 26/10 — prototype : les bandes LTV ont quitté la colonne KM pour
           la colonne LTV dessinée (demi-colonnes paire/impaire). Orange franc. */
        .ft-ltv-band {
          position: absolute;
          background-color: rgba(245, 158, 11, 0.6);
          pointer-events: none;
          z-index: 1;
        }

        .dark .ft-ltv-band {
          background-color: rgba(245, 158, 11, 0.55);
        }

        /* Colonne LTV dessinée : bordure avec KM + séparation paire/impaire. */
        .ft-ltv-sep {
          position: absolute;
          width: 1px;
          background-color: #000;
          pointer-events: none;
          z-index: 1;
        }
        .dark .ft-ltv-sep { background-color: #fff; }
        .ft-ltv-mid {
          position: absolute;
          width: 0;
          border-left: 1px dashed rgba(0, 0, 0, 0.3);
          pointer-events: none;
          z-index: 1;
        }
        .dark .ft-ltv-mid { border-left-color: rgba(255, 255, 255, 0.3); }
        /* Début / fin de chaque LTV : trait en travers de sa demi-colonne. */
        .ft-ltv-edge {
          position: absolute;
          height: 0;
          border-top: 2px solid var(--ltv-c, #7c2d12);
          margin-top: -1px;
          pointer-events: none;
          z-index: 2;
        }
        .dark .ft-ltv-edge { border-top-color: var(--ltv-c, #fdba74); }
        /* Une couleur par LTV (26/10) : inscription + traits de début/fin.
           Pas de rouge (confusion avec les vitesses SR en rouge). */
        .ft-ltv-c0 { --ltv-c: #1d4ed8; }  /* bleu */
        .ft-ltv-c1 { --ltv-c: #15803d; }  /* vert */
        .ft-ltv-c2 { --ltv-c: #7e22ce; }  /* violet */
        .ft-ltv-c3 { --ltv-c: #be185d; }  /* rose foncé */
        .ft-ltv-c4 { --ltv-c: #0e7490; }  /* bleu-vert */
        .ft-ltv-c5 { --ltv-c: #78350f; }  /* brun */
        .dark .ft-ltv-c0 { --ltv-c: #93c5fd; }
        .dark .ft-ltv-c1 { --ltv-c: #86efac; }
        .dark .ft-ltv-c2 { --ltv-c: #d8b4fe; }
        .dark .ft-ltv-c3 { --ltv-c: #f9a8d4; }
        .dark .ft-ltv-c4 { --ltv-c: #67e8f9; }
        .dark .ft-ltv-c5 { --ltv-c: #e2b98f; }
        .ft-ltv-label {
          position: absolute;
          z-index: 3;
          font-size: 10px;
          line-height: 11px;
          font-weight: 700;
          white-space: nowrap;
          padding: 0 2px;
          color: var(--ltv-c, #7c2d12);
          background: rgba(255, 255, 255, 0.85);
          pointer-events: none;
        }
        .dark .ft-ltv-label {
          color: var(--ltv-c, #fdba74);
          background: rgba(0, 0, 0, 0.8);
        }

        /* Graduations kilométriques (mode mise à l'échelle uniquement) — 14/08.
           TÉMOIN DE VIE avant tout : le 13/08 la fiche est restée figée sans que
           ce soit visible, faute de pouvoir distinguer « bloquée » de « zone
           sans inscription ». Ces traits bougent au défilement même là où il n'y
           a rien d'écrit.
           Cantonnées à la colonne KM et volontairement COURTES (20 % de sa
           largeur) : une séparation de ligne traverse toute la cellule, une
           graduation non — aucune confusion possible. */
        /* (La règle .ft-gap-sticky a été retirée le 15/08 avec le contenu
           collant des lignes d'espacement — cf. le rendu de tr.ft-scale-gap.) */

        .ft-km-tick {
          position: absolute;
          height: 1px;
          background-color: rgba(0, 0, 0, 0.28);
          pointer-events: none;
        }
        .dark .ft-km-tick { background-color: rgba(255, 255, 255, 0.34); }

        /* Tunnels (26/10) : gris clair dans la colonne KM. En clair, multiply
           garde les PK lisibles par-dessus ; en sombre, un gris plein rendrait
           illisibles les PK blancs → gris clair semi-transparent. z-index 0 :
           sous les LTV (z 1), et sous les graduations (même niveau, posées
           après dans le DOM). Teintes à ajuster à l'œil par l'utilisateur. */
        .ft-tunnel-band {
          position: absolute;
          background-color: #d9d9d9;
          mix-blend-mode: multiply;
          pointer-events: none;
          z-index: 0;
        }
        .dark .ft-tunnel-band {
          background-color: rgba(210, 210, 210, 0.22);
          mix-blend-mode: normal;
        }
        /* Graduation dans un tunnel : blanche, jour comme nuit. */
        .ft-km-tick-tunnel,
        .dark .ft-km-tick-tunnel { background-color: #ffffff; }

        /* Texte d'une note a zone : pose en haut de sa zone, au-dessus de la
           bande. Volontairement SANS hauteur ni overflow : le texte deborde
           vers le bas quand sa zone est trop courte pour le contenir.
           pointer-events auto (et non none comme la bande) pour que le texte
           reste selectionnable. */
        .ft-note-overlay {
          position: absolute;
          z-index: 3;
          padding: 0 4px;
          box-sizing: border-box;
        }

        /* ── SCROLL INTELLIGENT : les étiquettes ─────────────────────────────
           Métriques STRICTEMENT celles de .ft-td (police, graisse, hauteur de
           ligne, marge intérieure) : l'étiquette doit être indiscernable de la
           valeur qu'elle remplace dans la cellule. Fond transparent — la
           cellule, sa bordure et son surlignage orange restent visibles
           dessous. La position verticale est pilotée en JS, ne rien poser ici.
           ⚠️ Aucun accent grave dans ce bloc : il est à l'intérieur d'un gabarit
           de chaîne, un seul le refermerait. */
        .ft-scroll-label {
          position: absolute;
          z-index: 4;
          pointer-events: none;
          box-sizing: border-box;
          font-size: 16px;
          line-height: 1.2;
          font-weight: 600;
          text-align: center;
          padding: 4px 6px;
          color: #000;
          white-space: nowrap;
          overflow: hidden;
        }
        .dark .ft-scroll-label { color: #fff; }

        /* Zone CSV orange : la cellule Vmax y force son texte en noir, y compris
           en thème sombre. Une étiquette posée AU-DESSUS de la cellule n'hérite
           de rien — et comme elle se déplace dans son segment, elle entre et
           sort de l'orange sans qu'aucun rendu ne le sache. C'est donc le calage
           60 fps qui pose cette classe (cf. orangeRangesRef dans le code). */
        .dark .ft-scroll-label.ft-label-sur-orange { color: #000; }

        /* Radio / ETCS : valeur entouree d'un petit cercle (Ⓖ, ①), comme sur le
           document source et l'export PDF de l'editeur. */
        .ft-circled {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 1.45em;
          height: 1.45em;
          padding: 0 0.15em;
          border: 1px solid currentColor;
          border-radius: 999px;
          line-height: 1;
          box-sizing: border-box;
        }
        .dark .ft-note-surligne {
          background-color: rgba(251, 226, 213, 0.22);
        }

        /* Colonnes horaires (Arr / Pass / Dép) : centrage vertical. Repose sur la
           classe et non plus sur nth-child(6), l'ordre des colonnes ayant changé
           avec le format 2026 (4 colonnes horaires → 3). */
        .ft-hora-main {
          vertical-align: middle;
        }

        /* Colonne KM (3e) : peut contenir DEUX lignes aux transitions de réseau.
           Les sauts de ligne sont conservés et le contenu reste centré
           verticalement, y compris quand il n'y a qu'une seule valeur. */
        .ft-table td:nth-child(3) {
          white-space: pre-line;
          vertical-align: middle;
        }

        /* Radio : plus de reduction de taille. Le font-size 10px historique
           existait parce que la valeur etait longue (GSMR entoure) ; le format
           2026 fournit une seule lettre dans un cercle, qui doit avoir la meme
           taille que la valeur ETCS. */

        .ft-td-nivel {
          text-align: center;
        }

        .ft-v-cell {
          position: relative;
        }
        .ft-v-inner {
          position: relative;
          z-index: 1;
        }
        .ft-v-bar {
          position: absolute;
          left: 0;
          right: 0;
          top: 50%;
          transform: translateY(-50%);
          height: 2px;
          background: #000;
        }
        .dark .ft-v-bar {
          background: #fff;
        }

        .ft-rc-cell {
          position: relative;
        }
        .ft-rc-bar {
          position: absolute;
          left: 0;
          right: 0;
          top: 50%;
          transform: translateY(-50%);
          height: 2px;
          background: #000;
        }
        .dark .ft-rc-bar {
          background: #fff;
        }
        .ft-rc-value {
          position: relative;
          z-index: 1;
          text-align: center;
        }

        .ft-dependencia-cell {
          line-height: 1.2;
          font-weight: 600;
          font-size: 16px;
        }

        .ft-hora-cell {
          position: relative;
          display: flex;
          align-items: flex-end;
          justify-content: center;
          height: 1.2em;
          line-height: 1.1;
          font-size: 0.75rem;
          padding: 0 4px 2px;
        }
        .ft-hora-arrivee {
          font-style: italic;
          opacity: 0.6;
        }
        .ft-hora-depart {
          font-weight: 600;
        }
               /* Heures calculées (interpolées) : affichage gris + italique */
        .ft-hora-theo {
          font-style: italic;
          color: #6b7280;
          opacity: 0.85;

          /* ✅ iPad : hh:mm:ss -> réduction nette + prioritaire */
          font-size: 0.72em !important;
          line-height: 1.0 !important;
          white-space: nowrap;
        }
        .dark .ft-hora-theo {
          color: #9ca3af;
          opacity: 0.9;
        }

        .ft-rednote-line {
          font-size: 0.7rem;
          line-height: 1.2;
          font-style: italic;
          font-weight: 400;
          color: #dc2626;
        }
        .dark .ft-rednote-line {
          color: #f87171;
        }
        .ft-rednote-strong {
          font-weight: 700;
          font-style: normal;
        }

        .ft-ltvnote-line {
          font-size: 0.62rem;
          line-height: 1.08;
          font-style: italic;
          font-weight: 700;
          color: #f97316;
        }
        .dark .ft-ltvnote-line {
          color: #fb923c;
        }

        .ft-row-ltv-note .ft-td {
          padding-top: 1px;
          padding-bottom: 1px;
        }

        .ft-row-ltv-note .ft-dependencia-cell {
          line-height: 1.08;
        }

        .ft-row-spacer .ft-td {
          line-height: 0.4;
          font-weight: 400;
          height: 4px;
          padding: 2px 4px;
        }

        .ft-row-spacer .ft-td:not(.ft-hora-cell):not(:first-child):not(:nth-child(9)) {
          font-size: 0;
        }

        .ft-row-spacer td:nth-child(9) {
          font-size: 0.75rem;
          line-height: 1.1;
          font-weight: 600;
          text-align: center;
        }

        .ft-row-spacer .ft-hora-cell {
          display: table-cell;
          text-align: center;
          vertical-align: bottom;
          font-size: 0.75rem;
          line-height: 1.1;
          height: 1.2em;
          padding: 0 4px 2px;
        }

        /* Lignes de remarques rouges : on veut la même logique que pour les spacers,
           mais sur toute la hauteur de la ligne (même bas que le texte rouge) */
        .ft-row-inter .ft-hora-cell {
          display: table-cell;
          text-align: center;
          vertical-align: bottom;
          font-size: 0.75rem;
          line-height: 1.1;
          padding: 0 4px 2px;
        }

        .ft-row-spacer .ft-rc-bar,
        .ft-row-spacer .ft-rc-value,
        .ft-row-spacer .ft-v-bar {
          display: none;
        }
        .ft-row-spacer .ft-v-inner {
          font-size: 16px;
          line-height: 1.1;
          font-weight: 600;
          text-align: center;
          color: inherit;
        }

        .ft-row-inter .ft-rc-bar,
        .ft-row-inter .ft-rc-value,
        .ft-row-inter .ft-v-bar {
          display: none;
        }
        .ft-row-inter .ft-v-inner {
          text-align: center;
        }

        @media print {
          .ft-th {
            font-size: 0.75rem;
            line-height: 1.1;
            padding: 3px 4px;
          }
          .ft-td {
            font-size: 0.8rem;
            line-height: 1.15;
            padding: 3px 4px;
          }
          .ft-rednote-line {
            font-size: 0.6rem;
          }
          .ft-row-spacer .ft-td {
            height: 3px;
            padding: 2px 3px;
          }
        }

        .ft-wrap {
          position: relative;
        }

        .ft-bloqueo-overlay {
          position: absolute;
          left: 0;
          top: 50%;
          width: 13%;
          transform: translateY(-50%);
          display: flex;
          align-items: center;
          justify-content: center;
          font-weight: 700;
          font-size: 1rem;
          color: #000;
          pointer-events: none;
          z-index: 5;
        }

        .ft-radio-overlay {
          position: absolute;
          left: 84%;
          top: 50%;
          width: 6%;
          transform: translateY(-50%);
          display: flex;
          align-items: center;
          justify-content: center;
          font-weight: 600;
          font-size: 0.75rem;
          letter-spacing: 0.03em;
          color: #000;
          pointer-events: none;
          z-index: 5;
        }

        .dark .ft-bloqueo-overlay {
          color: #fff;
        }

        .dark .ft-radio-overlay {
          color: #fff;
        }

.ft-active-line {
  position: absolute;
  left: 0;
  right: 0;
  top: 40%;
  height: 2px;
  background: transparent; /* invisible mais garde la boîte */
  pointer-events: none;
  z-index: 6;
}

        /* Couleur du '>' de la ligne active (debug) */
        .ft-active-marker-gps {
          color: #16a34a; /* vert GPS */
        }

        .ft-active-marker-horaire {
          color: #2563eb; /* bleu HORAIRE */
        }

        .dark .ft-active-marker-gps {
          color: #4ade80;
        }

        .dark .ft-active-marker-horaire {
          color: #60a5fa;
        }

        /* Ligne selectionnee pour recalage manuel : cadre rouge clignotant.
           Couvre KM + Etablissements + Arr + Pass, et Dep EN PLUS lorsque cette
           derniere porte une heure (classe ft-has-depart, posee depuis la
           donnee). Un point de passage n'a pas de depart : le cadre s'arrete
           alors a la colonne Pass. */
        .ft-row-main.ft-row-selected td:nth-child(3),
        .ft-row-main.ft-row-selected td:nth-child(4),
        .ft-row-main.ft-row-selected td:nth-child(5),
        .ft-row-main.ft-row-selected td:nth-child(6),
        .ft-row-main.ft-row-selected.ft-has-depart td:nth-child(7) {
          border-top: 2px solid red;
          border-bottom: 2px solid red;
          animation: ft-selection-blink 1s step-start infinite;
        }

        .ft-row-main.ft-row-selected td:nth-child(3) {
          border-left: 2px solid red;
        }

        /* Bord droit : sur Pass par defaut... */
        .ft-row-main.ft-row-selected td:nth-child(6) {
          border-right: 2px solid red;
        }

        /* ...et reporte sur Dep quand celle-ci est englobee. */
        .ft-row-main.ft-row-selected.ft-has-depart td:nth-child(6) {
          border-right: none;
        }
        .ft-row-main.ft-row-selected.ft-has-depart td:nth-child(7) {
          border-right: 2px solid red;
        }

        @keyframes ft-selection-blink {
          0%, 50% {
            border-color: red;
          }
          50.01%, 100% {
            border-color: transparent;
          }
        }

      `}</style>

      <div className="ft-active-line" aria-hidden="true" />

      {/* FT FR (alternatif) — placeholder pour cette étape */}
      <div
        style={{ display: effectiveFtView === "FR" ? "block" : "none" }}
        className="p-3"
      >
        <div className="text-sm font-semibold">FT France</div>
        <div className="text-xs opacity-70">
          Mode FR activé. (Table France Perpignan→Figueres à brancher ensuite.)
        </div>
      </div>

      {/* FT ES (moteur existant, inchangé) */}
      {/* ⚠️ 14/08 — colonne flex pleine hauteur : l'en-tête fixe garde sa
          hauteur naturelle et FTScrolling prend LE RESTE (flex 1). Nécessaire
          depuis que l'application est plafonnée à l'écran (App `h-[100dvh]`) :
          c'est ce qui borne réellement le corps scrollable de la fiche. */}
      <div
        style={{
          display: effectiveFtView === "ES" ? "flex" : "none",
          flexDirection: "column",
          minHeight: 0,
          height: "100%",
        }}
        className={
          "ft-scroll-x " +
          (variant === "modern" ? "ft-modern-wrap" : "ft-classic-wrap")
        }
      >

        {/* En-tête fixe — hauteur naturelle, jamais compressé par le flex */}
        <table className="ft-table" style={{ flexShrink: 0 }}>
          <thead>
            <tr className="whitespace-nowrap">
              {/* En-têtes format 2026 (calqués sur l'export PDF de l'éditeur,
                  déjà validé visuellement) : francisés, 4 colonnes horaires
                  remplacées par 3, « Ramp Caract » remplacé par une flèche
                  oblique montante, ETCS toujours sans libellé. */}
              <th className="ft-th">Bloc</th>
              <th className="ft-th">Vmax</th>
              <th className="ft-th ft-th-km">
                <div className="ft-th-km-inner">
                  <span className="ft-th-ltv">LTV</span>
                  <span className="ft-th-km-label">KM</span>
                </div>
              </th>
              <th className="ft-th">Établissements</th>
              <th className="ft-th">Arr</th>
              <th className="ft-th">Pass</th>
              <th className="ft-th">Dép</th>
              <th className="ft-th">Radio</th>
              <th className="ft-th" aria-label="Rampe">↗</th>
              <th className="ft-th ft-th-n"></th>
            </tr>
          </thead>
        </table>

        {/* Corps scrollable */}
        <FTScrolling
          onScroll={handleScroll}
          onContainerRef={(el) => {
            scrollContainerRef.current = el;
            // Le conteneur n'est connu qu'ici : c'est le seul moment sûr pour
            // brancher l'observateur qui tient les étiquettes à jour.
            observerLesEtiquettes(el);
          }}
          overlay={
            (() => {
              // Hors mode test : on n'affiche que la FLÈCHE GAUCHE (pas la barre ni la flèche droite).
              // C'était réservé au GPS vert ; on l'autorise aussi en mode horaire (flèche rouge), même
              // règle d'affichage. La barre + flèche droite restent réservées au mode test.
              if (!testModeEnabled && gpsStateUi !== "GREEN" && referenceMode !== "HORAIRE") {
                return null;
              }

              const color =
                referenceMode === "HORAIRE"
                  ? "red"
                  : gpsStateUi === "GREEN"
                  ? "#16a34a" // vert (proche de tes codes GPS)
                  : gpsStateUi === "ORANGE"
                  ? "#f97316" // orange
                  : "red"; // GPS RED

              return (
                <div
                  ref={pinnedArrowRef}
                  style={{
                    position: "absolute",

                    // ✅ Étape 4-2b : top piloté par le state (timer) si dispo
                    // (#26 : en scroll épinglé, la boucle rAF surcharge ce `top`
                    //  via pinnedArrowRef pour un mouvement lissé à 60 fps.)
                    top:
                      typeof trainPosYpx === "number" && Number.isFinite(trainPosYpx)
                        ? `${trainPosYpx}px`
                        : (() => {
                            const container = scrollContainerRef.current;
                            if (!container) return "40vh";

                            const row = container.querySelector<HTMLTableRowElement>(
                              `tr.ft-row-main[data-ft-row="${activeRowIndex}"]`
                            );
                            if (!row) return "40vh";

                            const VISUAL_OFFSET_PX = -2;
                            const y =
                              row.offsetTop +
                              row.offsetHeight / 2 -
                              container.scrollTop +
                              VISUAL_OFFSET_PX;

                            const clamped = Math.max(0, Math.min(y, container.clientHeight));
                            return `${Math.round(clamped)}px`;
                          })(),

                    transform: "translateY(-6px)",

                    // Cale sur la geometrie MESUREE des colonnes (cf.
                    // `ftIndicCols`). Hors mode test : le triangle se pose sur
                    // le bord gauche de KM. En mode test : la barre couvre de
                    // la moitie de Vmax jusqu'au bord droit de KM.
                    // Les pourcentages ne servent plus que de repli avant la
                    // premiere mesure — ce sont les valeurs du PAYSAGE, donc
                    // justes le temps d'une image dans le cas courant.
                    ...(ftIndicCols
                      ? !testModeEnabled
                        ? { left: `${ftIndicCols.km.left}px`, width: "10px" }
                        : (() => {
                            const gauche =
                              ftIndicCols.vmax.left + ftIndicCols.vmax.width / 2;
                            const droite = ftIndicCols.km.left + ftIndicCols.km.width;
                            return {
                              left: `${Math.round(gauche)}px`,
                              width: `${Math.max(0, Math.round(droite - gauche))}px`,
                            };
                          })()
                      : {
                          left: !testModeEnabled ? "18%" : "13%",
                          width: !testModeEnabled ? "10px" : "14%",
                        }),
                    display: "flex",
                    alignItems: "center",
                    justifyContent: !testModeEnabled ? "flex-start" : "initial",
                    pointerEvents: "none",
                    zIndex: 999,
                  }}
                >
                  {/* Triangle gauche (pointe vers l’intérieur = vers la droite) */}
                  <div
                    style={{
                      width: 0,
                      height: 0,
                      borderTop: "6px solid transparent",
                      borderBottom: "6px solid transparent",
                      borderLeft: `10px solid ${color}`,
                    }}
                  />

                  {testModeEnabled && (
                    <>
                      {/* Barre */}
                      <div
                        style={{
                          flex: 1,
                          height: "2px",
                          background: color,
                        }}
                      />
                      {/* Triangle droite (pointe vers l’intérieur = vers la gauche) */}
                      <div
                        style={{
                          width: 0,
                          height: 0,
                          borderTop: "6px solid transparent",
                          borderBottom: "6px solid transparent",
                          borderRight: `10px solid ${color}`,
                        }}
                      />
                    </>
                  )}
                </div>
              );
            })()
          }
        >
          <div className="ft-body-scroll" onClick={handleBodyClick}>
            <table className="ft-table">
              <tbody>{rows}</tbody>
            </table>

            {/* Bandes de surlignage géographique des notes (zone « X al Y »).
                Posées en surimpression plutôt qu'en fond de cellule : une zone
                commence et finit à des PK quelconques, donc au milieu de lignes.
                `pointer-events: none` → aucun impact sur les clics existants. */}
            {/* Bandes LTV (orange très pâle), sous les bandes de notes.
                Déjà fusionnées à la mesure : une LTV imbriquée dans une autre ne
                produit pas de surcouche, donc pas d'assombrissement parasite. */}
            {/* Bandes de tunnel (gris clair, colonne KM, mise à l'échelle seule) —
                sous les bandes LTV et sous les graduations. */}
            {tunnelBands.map((b, k) => (
              <div
                key={`tunnel-band-${k}`}
                className="ft-tunnel-band"
                style={{ top: b.top, height: b.height, left: b.left, width: b.width }}
              />
            ))}

            {ltvBands.map((b, k) => (
              <div
                key={`ltv-band-${k}`}
                className="ft-ltv-band"
                style={{
                  top: b.top,
                  height: b.height,
                  left: b.left,
                  width: b.width,
                }}
              />
            ))}

            {/* Colonne LTV (prototype 26/10) : bordure droite + séparation des
                demi-colonnes paire/impaire, puis inscriptions « vitesse voie ». */}
            {ltvSep && (
              <>
                <div className="ft-ltv-sep" style={{ top: 0, height: ltvSep.height, left: ltvSep.left }} />
                <div className="ft-ltv-mid" style={{ top: 0, height: ltvSep.height, left: ltvSep.mid }} />
              </>
            )}
            {ltvEdges.map((e, k) => (
              <div key={`ltv-edge-${k}`} className={`ft-ltv-edge ft-ltv-c${e.color}`} style={{ top: e.top, left: e.left, width: e.width }} />
            ))}
            {ltvLabels.map((l, k) => (
              <div key={`ltv-lbl-${k}`} className={`ft-ltv-label ft-ltv-c${l.color}`} style={{ top: l.top, left: l.left }}>
                {l.text}
              </div>
            ))}

            {/* Graduations kilométriques — sous les bandes de notes, dans la
                seule colonne KM (cf. `.ft-km-tick`). */}
            {kmTicks.map((t, k) => (
              <div
                key={`km-tick-${k}`}
                className={t.tunnel ? "ft-km-tick ft-km-tick-tunnel" : "ft-km-tick"}
                style={{ top: t.top, left: t.left, width: t.width }}
              />
            ))}

            {noteBands.map((b, k) => (
              <div
                key={`note-band-${k}`}
                className="ft-note-band"
                style={{
                  top: b.top,
                  height: b.height,
                  left: b.left,
                  width: b.width,
                }}
              />
            ))}

            {/* Texte des notes à zone, posé EN HAUT de leur zone. Sans hauteur
                imposée : si le texte est plus haut que sa zone, il DÉBORDE vers
                le bas (choix du 12/08). Un surlignage qui mentirait sur la
                géographie serait pire qu'un texte qui dépasse. */}
            {noteOverlays.map((o, k) => {
              const e = rawEntries[o.entryIndex];
              if (!e) return null;
              return (
                <div
                  key={`note-overlay-${k}`}
                  className="ft-note-overlay"
                  style={{ top: o.top, left: o.left, width: o.width }}
                >
                  {renderDependenciaCell(e)}
                </div>
              );
            })}

            {/* ── SCROLL INTELLIGENT : la couche ──────────────────────────────
                Une étiquette par segment et par colonne. Le `top` n'est PAS posé
                ici : il dépend du défilement, donc il est écrit en DOM direct
                par `majEtiquettes` à 60 fps (cf. en tête de fichier). Le poser
                en React reviendrait à re-rendre toute la FT à chaque image. */}
            {ftLabels.map((L, k) => (
              <div
                key={`ft-label-${L.col}-${k}`}
                ref={(el) => {
                  labelNodesRef.current[k] = el;
                }}
                className={`ft-scroll-label ft-scroll-label-${L.col}`}
                style={{ left: L.left, width: L.width }}
              >
                {L.col === "radio" || L.col === "etcs"
                  ? renderCircledValue(L.valeur)
                  : L.valeur}
              </div>
            ))}
          </div>
        </FTScrolling>


      </div>
    </section>
  );
}