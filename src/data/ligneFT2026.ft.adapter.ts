// Adaptateur du normalisé 2026 vers le type FTEntry consommé par le bloc fiche
// train (FT.tsx, FTHorizontal.tsx, FTHorizontalSchedule.tsx).
//
// STRATÉGIE : produire EXACTEMENT la même forme que
// `ligneFT.normalized.adapter.ts` (getFtLignePair / getFtLigneImpair) pour que le
// code de rendu n'ait pas à changer de contrat. Seule la source change.
//
// Correspondances (vérifiées sur le fichier publié) :
//   bloc → bloqueo · rampe → rc · etablissement → dependencia
//   pkAdif/pkLfp/pkRfn → pk_adif/pk_lfp/pk_rfn · pkRac → pk_rac (NOUVEAU)
//   vmax / csv / radio / etcs : directs
//   horaires du train → arrivee / passage / depart (3 colonnes explicites, plus
//   de `hora` unique ni de `com`/`tecn`/`conc` calculés)
//
// Absents du 2026, donc reconstruits ici : `reseau` (déduit du PK renseigné) et
// les barres de zone (calculées, comme dans l'ancien adaptateur).

import type { FTEntry } from "./ligneFT";
// Normalisé 2026 PUBLIÉ par l'éditeur (écrit dans ce dépôt par « Publier »).
// Import STATIQUE : il part dans le bundle, donc disponible hors ligne — même
// principe que l'ancien normalisé, volontairement conservé (décision 11/08).
// ⚠️ Ce fichier est protégé dans PUSH.bat : ne jamais l'éditer à la main.
import ligneFt2026Published from "./normalized/ligneFT2026.normalized.json";

type Direction = "sudNord" | "nordSud";

const PUBLISHED_DOC = ligneFt2026Published as unknown as LigneFt2026Doc;

type LigneRow2026 = {
  type?: "note";
  texte?: string;
  position?: "au-dessus" | "en-dessous";
  surligne?: boolean;

  bloc?: string;
  vmax?: string;
  csv?: boolean;
  radio?: string;
  rampe?: string;
  etcs?: string;
  etablissement?: string;

  pkAdif?: string;
  pkLfp?: string;
  pkRac?: string;
  pkRfn?: string;
  pkInterne?: string;
};

type Horaire2026 = {
  arrivee?: string;
  passage?: string;
  depart?: string;
  /** 15/12 — absent = commercial. Affichage seulement (cf. FTEntry). */
  typeArret?: string;
  finCommercial?: string;
  /** 18/12 — renvoi de bas de page (texte TEL QUEL, sans le « (n) »). */
  renvoi?: string;
};

export type LigneMention = { titre?: string; contenu?: string };

export type LigneFt2026Doc = {
  ligneVersions?: Record<
    string,
    {
      sudNord?: LigneRow2026[];
      nordSud?: LigneRow2026[];
      mentions?: LigneMention[];
    }
  >;
  trains?: Record<
    string,
    {
      variants?: Array<{
        ligneVersionId?: string;
        meta?: { direction?: string; horaires?: Record<string, Horaire2026> };
      }>;
    }
  >;
};

// Ordre des référentiels PK DANS LE SENS DE MARCHE. Sert au PK affiché (empilé
// aux transitions) et à la déduction du réseau. Repris de `kmDisplay()` de
// l'éditeur (`buildFtRows2026.ts`), déjà validé visuellement.
const PK_FIELDS_BY_DIRECTION: Record<Direction, ReadonlyArray<keyof LigneRow2026>> = {
  sudNord: ["pkAdif", "pkLfp", "pkRac", "pkRfn"],
  nordSud: ["pkRfn", "pkRac", "pkLfp", "pkAdif"],
};

// RAC (raccordement) est rattaché à LFP : cohérent avec `networkFromSkm()`
// (gpsPkEngine), qui regroupe déjà LFP_MAIN + LFP_LINK sous "LFP".
const NETWORK_OF_FIELD: Record<string, "ADIF" | "LFP" | "RFN"> = {
  pkAdif: "ADIF",
  pkLfp: "LFP",
  pkRac: "LFP",
  pkRfn: "RFN",
};

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const n = parseFloat(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : undefined;
};

/** PK non vides, dans l'ordre du sens de marche (le réseau quitté d'abord). */
function pkFieldsPresent(row: LigneRow2026, direction: Direction): string[] {
  return PK_FIELDS_BY_DIRECTION[direction].filter(
    (f) => str(row[f]) !== undefined
  ) as string[];
}

/**
 * Clé de jointure avec les horaires du train : PK composite `adif|lfp|rac|rfn`,
 * exactement la clé produite par l'éditeur (`identityKey`).
 */
function horaireKey(row: LigneRow2026): string {
  return [row.pkAdif ?? "", row.pkLfp ?? "", row.pkRac ?? "", row.pkRfn ?? ""].join("|");
}

/**
 * Ajoute une barre de zone au changement de valeur. Patron unique repris des 4
 * fonctions de l'ancien adaptateur (addVmaxBars / addRcBars / addBloqueoBars /
 * addRadioBars) — la valeur est PROPAGÉE quand la ligne ne la porte pas.
 */
function addZoneBars(
  entries: FTEntry[],
  read: (e: FTEntry) => string | number | undefined,
  mark: (e: FTEntry) => FTEntry
): FTEntry[] {
  let previous: string | number | undefined;
  let hasPreviousDataRow = false;

  return entries.map((entry) => {
    if (entry.isNoteOnly) return entry;

    const raw = read(entry);
    const current = raw !== undefined ? raw : previous;

    if (!hasPreviousDataRow) {
      hasPreviousDataRow = true;
      previous = current;
      return entry;
    }

    const shouldAddBar = current !== previous;
    previous = current;

    return shouldAddBar ? mark(entry) : entry;
  });
}

/**
 * Extrait l'intervalle kilométrique d'un texte de note surlignée.
 *
 * Formats rencontrés dans le document source (tous acceptés) :
 *   "80km/h circulation en MODE SR et en BSL — 621.692 al 623.758"
 *   "155  TASF KM 715.514 al 716.838"        (KM détaché)
 *   "60km/h … — KM619.933 al 619.500"        (KM collé, bornes DÉCROISSANTES)
 *
 * Les bornes sont renvoyées NORMALISÉES en ordre croissant : le document les
 * écrit dans le sens de circulation, mais une zone géographique n'a pas de sens.
 *
 * ⚠️ Le mot « al » seul ne suffit pas : la note "80 AL PASO V3 V4 V6" ne doit
 * PAS matcher. D'où l'exigence d'un NOMBRE de part et d'autre.
 */
function parseNoteZone(texte: string): { from: number; to: number } | null {
  const m = /(\d{3}(?:[.,]\d{1,3})?)\s*al\s*(?:km\s*)?(\d{3}(?:[.,]\d{1,3})?)/i.exec(
    texte
  );
  if (!m) return null;

  const a = parseFloat(m[1].replace(",", "."));
  const b = parseFloat(m[2].replace(",", "."));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;

  return { from: Math.min(a, b), to: Math.max(a, b) };
}

function buildFtEntries2026(
  rows: LigneRow2026[],
  direction: Direction,
  horaires: Record<string, Horaire2026>
): FTEntry[] {
  // 18/12 — Renvois de bas de page numérotés dans l'ordre du parcours (les lignes
  // sont stockées dans l'ordre de marche du sens, cf. getFtEntriesOriented).
  let renvoiN = 0;
  const entries: FTEntry[] = rows.map((row) => {
    // --- Ligne de note ---
    if (row.type === "note") {
      const texte = str(row.texte) ?? "";
      const surligne = row.surligne === true;
      // Zone kilométrique extraite pour TOUTES les notes qui en portent une,
      // surlignées ou non (décision 12/08) : elle sert à PLACER la note (en haut
      // de sa zone), pas seulement à la peindre. Le champ `surligne` ne pilote
      // que la peinture de la bande — le filtrage se fait donc côté rendu.
      const zone = parseNoteZone(texte);

      return {
        pk: "",
        dependencia: "",
        isNoteOnly: true,
        // ⚠️ UNIQUEMENT `notes` (tableau), JAMAIS `note` en plus : le rendu
        // VERTICAL prend l'un OU l'autre, mais FTHorizontal empile les DEUX
        // (`rowNotes.push(e.note)` puis `push(...e.notes)`) → chaque remarque
        // rouge apparaîtrait deux fois. Bug constaté en test le 11/08.
        notes: texte ? [texte] : [],
        noteSurligne: surligne,
        // Placement (champ `position` du 2026) : "en-dessous" = collée au PK
        // PRÉCÉDENT, "au-dessus" = collée au PK SUIVANT (comportement de juin).
        notePosition: row.position === "en-dessous" ? "en-dessous" : "au-dessus",
        ...(zone ? { noteZoneFrom: zone.from, noteZoneTo: zone.to } : {}),
      } as FTEntry;
    }

    // --- Ligne de données ---
    const present = pkFieldsPresent(row, direction);
    const pkDisplay = present
      .map((f) => str(row[f as keyof LigneRow2026]))
      .filter(Boolean)
      .join("\n");

    const entry: FTEntry = {
      // `pk` = PK CONTINU INTERNE (615.9 → 805.5), comme dans l'ancien format.
      // ⚠️ NE PAS y mettre le PK du réseau : `pk` sert aux CALCULS (plage de PK
      // du parcours qui filtre les LTV, zones CSV, breakpoints...) et doit rester
      // MONOTONE sur tout le trajet. Avec un PK par réseau, Barcelone donnait
      // 621.0 (ADIF) et Perpignan 467.5 (RFN) → plage [467.5 ; 621.0] et LTV
      // totalement fausses (bug constaté en test le 11/08).
      // L'affichage, lui, passe par `pk_display` (PK réseau, empilé aux transitions).
      pk: str(row.pkInterne) ?? "",
      dependencia: str(row.etablissement) ?? "",
    };

    // PK affiché : empilé seulement s'il y a réellement plusieurs référentiels.
    if (pkDisplay) entry.pk_display = pkDisplay;

    const network = present.length > 0 ? NETWORK_OF_FIELD[present[0]] : undefined;
    if (network) entry.network = network;

    const pkAdif = str(row.pkAdif);
    const pkLfp = str(row.pkLfp);
    const pkRac = str(row.pkRac);
    const pkRfn = str(row.pkRfn);
    if (pkAdif) entry.pk_adif = pkAdif;
    if (pkLfp) entry.pk_lfp = pkLfp;
    if (pkRac) entry.pk_rac = pkRac;
    if (pkRfn) entry.pk_rfn = pkRfn;

    const pkInternal = num(row.pkInterne);
    if (pkInternal !== undefined) entry.pk_internal = pkInternal;

    const bloqueo = str(row.bloc);
    if (bloqueo) entry.bloqueo = bloqueo;

    const vmax = num(row.vmax);
    if (vmax !== undefined) entry.vmax = vmax;
    if (row.csv === true) entry.vmax_highlight = true;

    const radio = str(row.radio);
    if (radio) entry.radio = radio;

    const rc = num(row.rampe);
    if (rc !== undefined) entry.rc = rc;

    const etcs = str(row.etcs);
    if (etcs) entry.etcs = etcs;

    // --- Horaires du train : 3 colonnes explicites, aucune conversion ---
    const h = horaires[horaireKey(row)];
    if (h) {
      const arrivee = str(h.arrivee);
      const passage = str(h.passage);
      const depart = str(h.depart);
      if (arrivee) entry.arrivee = arrivee;
      if (passage) entry.passage = passage;
      if (depart) entry.depart = depart;

      // 15/12 — Type d'arrêt (livrets V3). Seulement sur un ARRÊT (arrivée
      // ou départ). `finCommercial` n'a de sens que pour un arrêt mixte ;
      // sans elle, un mixte est affiché comme un arrêt commercial ordinaire.
      const renvoi = str(h.renvoi);
      if (renvoi) {
        entry.renvoiNum = ++renvoiN;
        entry.renvoiTexte = renvoi;
      }

      if (arrivee || depart) {
        if (h.typeArret === "technique") {
          entry.typeArret = "technique";
        } else if (h.typeArret === "mixte") {
          const fin = str(h.finCommercial);
          if (fin) {
            entry.typeArret = "mixte";
            entry.finCommercial = fin;
          }
        }
      }

      // (Le pont de compatibilité `hora`/`com` a été retiré le 11/08 : tous les
      // consommateurs — bloc horaire horizontal, « prochain arrêt », détection
      // d'arrêt, stand-by — lisent désormais directement arrivee/passage/depart.)
    }

    // Clé de traçabilité (l'ancien format utilisait `rowKey` pour la jointure ;
    // ici la jointure est déjà faite, on la conserve pour le débogage).
    entry.rowKey = horaireKey(row);

    return entry;
  });

  // Barres de zone — mêmes règles que l'ancien adaptateur, plus ETCS (nouveau).
  let out = addZoneBars(entries, (e) => e.vmax, (e) => ({ ...e, vmax_bar: true }));
  out = addZoneBars(out, (e) => e.rc, (e) => ({ ...e, rc_bar: true }));
  out = addZoneBars(out, (e) => e.bloqueo, (e) => ({ ...e, bloqueo_bar: 1 }));
  out = addZoneBars(out, (e) => e.radio, (e) => ({ ...e, radio_bar: true }));
  out = addZoneBars(out, (e) => e.etcs, (e) => ({ ...e, etcs_bar: true }));

  return out;
}

/** Version de ligne référencée par le train, sinon la première disponible. */
function resolveLigneRows(
  doc: LigneFt2026Doc,
  trainNumber: number | string | null | undefined,
  direction: Direction
): { rows: LigneRow2026[]; horaires: Record<string, Horaire2026> } {
  const versions = doc?.ligneVersions ?? {};
  const key = String(trainNumber ?? "").trim();
  // 23/10 — train créé : lignes de la 1re version, heures saisies.
  const sdm = doc === PUBLISHED_DOC ? sdmFor(trainNumber) : null;
  if (sdm) {
    const vid = Object.keys(versions)[0] ?? "";
    return { rows: versions[vid]?.[direction] ?? [], horaires: sdm.horaires };
  }
  const variant = key ? doc?.trains?.[key]?.variants?.[0] : undefined;

  const versionId =
    (variant?.ligneVersionId && versions[variant.ligneVersionId]
      ? variant.ligneVersionId
      : Object.keys(versions)[0]) ?? "";

  return {
    rows: versions[versionId]?.[direction] ?? [],
    horaires: variant?.meta?.horaires ?? {},
  };
}

// Mêmes noms/sémantique que l'ancien adaptateur : « Pair » = jeu sudNord,
// « Impair » = jeu nordSud (nommage historique conservé pour ne rien casser).
export function getFtLignePair2026(
  doc: LigneFt2026Doc,
  trainNumber: number | string | null | undefined
): FTEntry[] {
  const { rows, horaires } = resolveLigneRows(doc, trainNumber, "sudNord");
  return buildFtEntries2026(rows, "sudNord", horaires);
}

export function getFtLigneImpair2026(
  doc: LigneFt2026Doc,
  trainNumber: number | string | null | undefined
): FTEntry[] {
  const { rows, horaires } = resolveLigneRows(doc, trainNumber, "nordSud");
  return buildFtEntries2026(rows, "nordSud", horaires);
}

// ---------------------------------------------------------------------------
// Point d'entrée du bloc fiche train : MÊMES SIGNATURES que l'ancien
// adaptateur, pour que les composants n'aient qu'une ligne d'import à changer.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 23/10 — TRAIN CRÉÉ (« Créer un train », SDM) côté 2026.
// Jusqu'ici le train créé n'existait que dans l'ANCIEN adaptateur
// (`ligneFT.normalized.adapter.ts`, `setSdmSessionTrain`) : le bloc fiche train
// (FT, FTHorizontal, FTHorizontalSchedule) lit TOUT ici, dans le 2026 publié, où
// ce numéro est inconnu → aucune heure, pas d'origine/destination (horizontal
// affichant toute la ligne), sens par parité. Constaté en ligne le 23/10.
// Ici : une session « train créé » consultée par resolveLigneRows (horaires) et
// trainMeta (origine/destination/direction).
// ---------------------------------------------------------------------------
export type SdmStation2026 = { name: string; pk: string; key: string };

const sdmKey2026 = (n: string | number): string =>
  String(n ?? "").trim().replace(/^0+(?=\d)/, "");

const normStationName = (v: string): string =>
  (v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function firstVersionRows(direction: Direction): LigneRow2026[] {
  const versions = PUBLISHED_DOC.ligneVersions ?? {};
  const first = versions[Object.keys(versions)[0] ?? ""];
  return first?.[direction] ?? [];
}

/**
 * Établissements de la ligne dans l'ORDRE DE PARCOURS, depuis le 2026 publié
 * (noms EXACTS du fichier, donc jointure sûre avec les lignes affichées).
 * `key` = clé composite des PK (`horaireKey`), la même que celle des horaires.
 */
export function getStationsInTravelOrder2026(sudNord: boolean): SdmStation2026[] {
  const direction: Direction = sudNord ? "sudNord" : "nordSud";
  const seen = new Set<string>();
  const out: SdmStation2026[] = [];
  for (const row of firstVersionRows(direction)) {
    if (row.type === "note") continue;
    const name = str(row.etablissement);
    if (!name) continue;
    const key = horaireKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    const present = pkFieldsPresent(row, direction);
    const pk = present.length ? str(row[present[0] as keyof LigneRow2026]) ?? "" : "";
    out.push({ name, pk, key });
  }
  return out;
}

export type SdmSession2026Input = {
  trainNumber: string;
  sudNord: boolean;
  origine: string;
  destination: string;
  type?: string;
  // Heures saisies "HH:MM" ou "" ; `key` = clé PK 2026 si connue (trains créés
  // depuis le 23/10), sinon jointure par le NOM (trains créés avant).
  stations: { name: string; key?: string; arr: string; dep: string }[];
};

let sdmSession2026: {
  key: string;
  direction: Direction;
  origine: string;
  destination: string;
  type?: string;
  horaires: Record<string, Horaire2026>;
} | null = null;

function sdmFor(trainNumber: number | string | null | undefined) {
  if (!sdmSession2026) return null;
  const k = sdmKey2026(String(trainNumber ?? ""));
  return k && k === sdmSession2026.key ? sdmSession2026 : null;
}

/**
 * Active (ou désactive avec `null`) le train créé pour le bloc fiche train.
 * Règle des heures (même que l'ancien adaptateur) : origine = départ seul ;
 * destination = arrivée seule ; gare intermédiaire avec arrivée ET départ
 * différents = arrêt (les deux) ; une seule heure = passage.
 */
export function setSdmSessionTrain2026(input: SdmSession2026Input | null): void {
  if (!input) { sdmSession2026 = null; return; }
  const direction: Direction = input.sudNord ? "sudNord" : "nordSud";
  const rows = firstVersionRows(direction).filter((r) => r.type !== "note" && str(r.etablissement));
  const byKey = new Map<string, LigneRow2026>();
  const byName = new Map<string, LigneRow2026>();
  for (const r of rows) {
    const k = horaireKey(r);
    if (!byKey.has(k)) byKey.set(k, r);
    const n = normStationName(r.etablissement ?? "");
    if (n && !byName.has(n)) byName.set(n, r);
  }
  const horaires: Record<string, Horaire2026> = {};
  const n = input.stations.length;
  input.stations.forEach((st, i) => {
    const row =
      (st.key && byKey.get(st.key)) || byName.get(normStationName(st.name)) || undefined;
    if (!row) return;
    const arr = str(st.arr) ?? "";
    const dep = str(st.dep) ?? "";
    let h: Horaire2026 | null = null;
    if (i === 0) {
      const v = dep || arr; if (v) h = { depart: v };
    } else if (i === n - 1) {
      const v = arr || dep; if (v) h = { arrivee: v };
    } else if (arr && dep && arr !== dep) {
      h = { arrivee: arr, depart: dep };
    } else {
      const v = dep || arr; if (v) h = { passage: v };
    }
    if (h) horaires[horaireKey(row)] = h;
  });
  sdmSession2026 = {
    key: sdmKey2026(input.trainNumber),
    direction,
    origine: input.origine,
    destination: input.destination,
    type: str(input.type),
    horaires,
  };
}

export function getFtLignePair(
  trainNumber: number | string | null | undefined
): FTEntry[] {
  return getFtLignePair2026(PUBLISHED_DOC, trainNumber);
}

export function getFtLigneImpair(
  trainNumber: number | string | null | undefined
): FTEntry[] {
  return getFtLigneImpair2026(PUBLISHED_DOC, trainNumber);
}

/** Métadonnées du train dans le normalisé publié (1re variante). */
function trainMeta(trainNumber: number | string | null | undefined) {
  const key = String(trainNumber ?? "").trim();
  if (!key) return undefined;
  // 23/10 — train créé : ses métadonnées priment sur le publié (même numéro).
  const sdm = sdmFor(trainNumber);
  if (sdm) {
    return { origine: sdm.origine, destination: sdm.destination, direction: sdm.direction };
  }
  return PUBLISHED_DOC.trains?.[key]?.variants?.[0]?.meta as
    | {
        origine?: string;
        destination?: string;
        direction?: string;
        numeroFrance?: string;
      }
    | undefined;
}

/**
 * Numéro FRANÇAIS du train, lu dans le normalisé 2026.
 *
 * ⚠️ 20/08 — POURQUOI CETTE FONCTION EXISTE ICI ALORS QU'ELLE EXISTE DÉJÀ dans
 * `ligneFT.normalized.adapter.ts`. Celle de l'ancien adaptateur interroge
 * l'ANCIEN normalisé, dont les trains montants sont indexés par leur numéro
 * FRANÇAIS (9710, 9712, 9714), alors que le normalisé 2026 les indexe par leur
 * numéro ESPAGNOL (9711, 9713, 9715). Elle ne trouvait donc aucune clé pour un
 * train nordSud et renvoyait `undefined` — d'où `hasNumeroFrance: false` dans
 * TitleBar, et la bascule de numéro à la frontière impossible, ni en
 * automatique ni en manuel (constaté en ligne le 20/08 sur le 9715, sur les
 * DEUX iPad).
 * Les trains sudNord (9705, 9707, 9709) n'étaient pas touchés : leur clé existe
 * à l'identique dans les deux fichiers.
 */
export function getTrainNumeroFrance(
  trainNumber: number | string | null | undefined
): string | undefined {
  return str(trainMeta(trainNumber)?.numeroFrance);
}

export function getTrainOrigine(
  trainNumber: number | string | null | undefined
): string | undefined {
  return str(trainMeta(trainNumber)?.origine);
}

export function getTrainDestination(
  trainNumber: number | string | null | undefined
): string | undefined {
  return str(trainMeta(trainNumber)?.destination);
}

/**
 * Sens de circulation DÉCLARÉ du train, tel qu'il figure dans le normalisé.
 *
 * ⚠️ Ne JAMAIS le déduire de la parité du numéro : elle ne le prédit pas.
 * 9711, 9713 et 9715 sont IMPAIRS mais circulent en `nordSud` ; 38510 est PAIR
 * et circule aussi en `nordSud`. C'est la cause du bug du 12/08 où le 9713
 * (Perpignan → Barcelone) s'affichait dans le sens Barcelone → Perpignan.
 */
export function getTrainDirection(
  trainNumber: number | string | null | undefined
): Direction | null {
  const d = str(trainMeta(trainNumber)?.direction);
  return d === "sudNord" || d === "nordSud" ? d : null;
}

/**
 * SOURCE UNIQUE DE VÉRITÉ pour le sens d'un train (13/08).
 *
 * `true` = sudNord (Can Tunis → Perpignan, s_km croissant),
 * `false` = nordSud, `null` = numéro inexploitable.
 *
 * Priorité au sens DÉCLARÉ du normalisé ; repli sur la parité du numéro pour un
 * train inconnu (ancien comportement). ⚠️ La parité seule est FAUSSE pour
 * 9711/9713/9715 (impairs mais nordSud) — cause des bugs du 13/08. Tout code qui
 * refait `n % 2` de son côté est un bug en sursis : passer par ici.
 */
export function isTrainSudNord(
  trainNumber: number | string | null | undefined
): boolean | null {
  const declared = getTrainDirection(trainNumber);
  if (declared) return declared === "sudNord";
  const n =
    typeof trainNumber === "number"
      ? trainNumber
      : parseInt(String(trainNumber ?? "").trim(), 10);
  if (!Number.isFinite(n)) return null;
  return n % 2 !== 0;
}

/**
 * Entrées FT dans l'ORDRE DE PARCOURS du train — les deux tables du normalisé
 * étant déjà stockées dans l'ordre de parcours, il n'y a JAMAIS d'inversion à
 * faire (le `.reverse()` historique remettait la fiche à contre-sens).
 */
export function getFtEntriesOriented(
  trainNumber: number | string | null | undefined
): FTEntry[] {
  const sudNord = isTrainSudNord(trainNumber);
  if (sudNord == null) return [];
  return sudNord ? getFtLignePair(trainNumber) : getFtLigneImpair(trainNumber);
}

/**
 * MENTIONS de la version de ligne (saisies dans l'éditeur, ex. « Vitesses
 * limites en rouge pour circulation en MODE SR, BSL »). Affichées dans le
 * cadre « prochain arrêt » (demande du 13/08). ⚠️ `titre` peut être vide.
 */
/**
 * 18/12 — RENVOIS de bas de page du train (livret V3 : « GIRONA (1) » sur le 9711),
 * saisis dans l'éditeur pour CE train seulement. Affichés après les mentions de la
 * ligne, précédés de leur numéro ; le numéro est aussi en exposant après le nom.
 */
export function getTrainRenvois(
  trainNumber: number | string | null | undefined
): Array<{ num: number; texte: string }> {
  if (trainNumber == null || trainNumber === "") return [];
  return getFtEntriesOriented(trainNumber)
    .filter((e) => typeof e.renvoiNum === "number" && !!e.renvoiTexte)
    .map((e) => ({ num: e.renvoiNum as number, texte: e.renvoiTexte as string }))
    .sort((a, b) => a.num - b.num);
}

export function getLigneMentions(): LigneMention[] {
  const versions = PUBLISHED_DOC.ligneVersions ?? {};
  const first = versions[Object.keys(versions)[0] ?? ""];
  const list = first?.mentions;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (m) =>
      m &&
      ((typeof m.titre === "string" && m.titre.trim() !== "") ||
        (typeof m.contenu === "string" && m.contenu.trim() !== ""))
  );
}
