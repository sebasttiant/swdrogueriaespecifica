// --------------------------------------------------------------------------
// Quién sobrevive cuando varias filas comparten el mismo número de Orión.
//
// Es puro a propósito: el servicio de merge lo usa y los tests lo fijan sin
// base. La regla existe para que 160 grupos no se resuelvan a mano uno por uno
// cuando la evidencia es mecánica —y para que lo que NO es mecánico (dos
// copias con stock) quede bloqueado, no fusionado a ciegas.
//
// Orden:
//   1. Si más de una fila tiene stock > 0:
//        - sin `consolidateStock` → BLOQUEADO (el merge clásico no mueve lotes);
//        - con `consolidateStock` → se elige como en el paso 3 y el servicio
//          mueve los lotes de los perdedores al sobreviviente.
//   2. Si exactamente una tiene stock → esa sobrevive (conserva sus lotes y
//      no se mueve ninguna unidad), haya o no consolidación autorizada.
//   3. Si ninguna tiene stock → prefiere la que ya está en forma canónica
//      `A{núcleo}`; si nadie, la más vieja (createdAt, luego id).
// --------------------------------------------------------------------------

export type OrionConflictCandidate = {
  id: string;
  orionCode: string;
  /** Cantidad en lotes legados + canónicos; 0 si no hay. */
  stock: number;
  createdAt: Date;
};

export type SurvivorDecision =
  | { status: "pick"; survivorId: string }
  | { status: "blocked"; reason: string };

/**
 * Elige el sobreviviente de un grupo que ya comparte el mismo núcleo numérico.
 */
export function pickOrionConflictSurvivor(
  canonicalCode: string,
  candidates: OrionConflictCandidate[],
  options: { consolidateStock?: boolean } = {},
): SurvivorDecision {
  if (candidates.length < 2) {
    return {
      status: "blocked",
      reason: "Un grupo de conflicto necesita al menos dos productos.",
    };
  }

  const withStock = candidates.filter((row) => row.stock > 0);
  if (withStock.length > 1 && !options.consolidateStock) {
    const ids = withStock.map((row) => `${row.id}(${row.stock})`).join(", ");
    return {
      status: "blocked",
      reason: `Más de una copia tiene stock: ${ids}. Consolidá inventario antes del merge.`,
    };
  }
  // Una sola copia con stock sobrevive siempre: así la consolidación no mueve
  // lotes que no necesita mover. El desempate canónico/antigüedad queda para
  // "ninguna con stock" o "varias con stock y consolidación autorizada".
  if (withStock.length === 1) {
    return { status: "pick", survivorId: withStock[0]!.id };
  }

  const alreadyCanonical = candidates.find((row) => row.orionCode === canonicalCode);
  if (alreadyCanonical) {
    return { status: "pick", survivorId: alreadyCanonical.id };
  }

  const oldest = [...candidates].sort((a, b) => {
    const byTime = a.createdAt.getTime() - b.createdAt.getTime();
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  })[0];
  return { status: "pick", survivorId: oldest!.id };
}
