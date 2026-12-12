import {
  useIdentitySource,
  useLiveMilitarySource,
} from '../../services/militaryRegistry.js';

/**
 * Classification adapter: demo follows the demo source's identities, live
 * restores the live military source. Keeping this here prevents the app root
 * from knowing the registry's concrete functions.
 */
export function configureSourceClassification(mode, source) {
  if (mode === 'demo') useIdentitySource(source);
  else useLiveMilitarySource();
}
