/**
 * Proper names in every translation Gemini is asked for (12/10/2026, the user's rule: «No podemos traducir los
 * nombres propios»). The name itself stays; a generic word around it and a descriptive nickname may be translated.
 * Used by the Viral Clips texts and graphics, the trailers and the other languages (Etapa 11).
 */
export function properNamesRule(langName: string): string {
  return (
    `PROPER NAMES: never translate a proper name. The name of a person, an institution, a camp, a ship, a building, ` +
    `a street or a small place stays exactly as in the original (e.g. "Triscornia", "Frank Menocal"); only countries ` +
    `and big cities with a well-established ${langName} name use it. A generic word that goes with a name may be ` +
    `translated ("Campamento de Triscornia" -> "Triscornia Camp"), and so may a descriptive nickname that is not a ` +
    `name ("la cárcel de rosales" -> "the rose-garden prison").`
  );
}
