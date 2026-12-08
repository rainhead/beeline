/**
 * Where an iNaturalist observation can be read on iNaturalist itself. Every page that links to an observation builds
 * the address here (as `ecdysisRecordUrl` does for Ecdysis), so a change of address is made once.
 */
export function inatObservationUrl(observationId: number | bigint | string): string {
  return `https://www.inaturalist.org/observations/${observationId}`;
}

/**
 * Where an observation is edited on iNaturalist: a link that asks someone to fix the observation opens here, saving
 * them the step of finding the edit button. Not for a host plant to identify, which is done on the observation's page.
 */
export function inatObservationEditUrl(observationId: number | bigint | string): string {
  return `${inatObservationUrl(observationId)}/edit`;
}
