// src/data/bslSpeeds.ts
//
// Vitesses limites en MODE BSL (signalisation latérale, hors ETCS) qui DIFFÈRENT de la
// vitesse de ligne, section ADIF Barcelone → Figueres. Exprimées en PK interne (= PK ADIF
// sur cette section), valables dans les deux sens.
//
// Source (28/11/2026) : document officiel ADIF des vitesses limites, lu par l'utilisateur ;
// les cinq paliers correspondent aux cinq notes rouges déjà présentes dans la fiche train
// (« 60km/h circulation en MODE SR et en BSL », « 35 vias estacionam V11 V19 / V10 V18 »,
// « 155 TASF », « 80 AL PASO V3 V4 V6 »). Bornes des deux paliers « par voie » tranchées par
// l'utilisateur :
//  - La Sagrera 35 : même étendue que le 45 de la fiche (PK 626.7 → 629.4) — les voies 10,
//    11, 18 et 19 sont les SEULES en service, donc la réduction vaut pour toutes ;
//  - Figueres 80 : bornes de la LTV 30 voies 4 et 6 (DHLTV du 20/11/2026, PK 749.165 → 750.330)
//    — les voies 3, 4 et 6 sont les seules empruntées par un train commercial.
//
// Usage : FTHorizontal — bouton BSL du bloc info activé → la courbe Vmax affichée est la
// courbe de ligne PLAFONNÉE par ces paliers (les LTV s'appliquent toujours par-dessus).
// Vue verticale : rien (les notes rouges y restent).
//
// ⚠️ Fichier d'INFRASTRUCTURE statique, comme tunnelZones.ts : NON éditable dans l'éditeur.
// À déplacer dans le normalisé 2026 le jour où ces paliers devront être édités sans redéploiement.

export type BslSpeed = {
  id: string
  /** PK interne de début (le plus petit). */
  pkMin: number
  /** PK interne de fin (le plus grand). */
  pkMax: number
  /** Vitesse limite en BSL (km/h). */
  vmax: number
  /** Origine de la valeur et des bornes (documentation). */
  origine: string
}

export const BSL_SPEEDS: BslSpeed[] = [
  { id: "BSL-60-619",  pkMin: 619.500, pkMax: 619.933, vmax: 60,  origine: "Note rouge « 60km/h MODE SR et BSL », KM 619.500 al 619.933" },
  { id: "BSL-80-621",  pkMin: 621.692, pkMax: 623.758, vmax: 80,  origine: "Note rouge « 80km/h MODE SR et BSL », 621.692 al 623.758" },
  { id: "BSL-35-SAG",  pkMin: 626.700, pkMax: 629.400, vmax: 35,  origine: "La Sagrera, voies 10/11/18/19 (seules en service) — étendue du 45 de la fiche" },
  { id: "BSL-155-715", pkMin: 715.514, pkMax: 716.838, vmax: 155, origine: "Note rouge « 155 TASF », KM 715.514 al 716.838" },
  { id: "BSL-80-FIG",  pkMin: 749.165, pkMax: 750.330, vmax: 80,  origine: "Figueres au passage, voies 3/4/6 — bornes de la LTV 30 voies 4 et 6 (DHLTV 20/11/2026)" },
]
