import { smoke, smokeProjectRoot } from '../plugins/ultragemini/scripts/lib/smoke.mjs';
import { emit, addSecrets } from '../plugins/ultragemini/scripts/lib/output.mjs';
import { envelope } from '../plugins/ultragemini/scripts/lib/envelope.mjs';

addSecrets(process.env.ULTRAGEMINI_API_KEY);
try {
  const result = await smoke({ projectRoot: smokeProjectRoot() });
  await emit(result.value, result);
  process.exitCode = result.exitCode;
} catch (error) {
  await emit(envelope({}, undefined, undefined, { error }));
  process.exitCode = error.exitCode ?? 1;
}
