import type { CharacterDefinition } from './types';
import pixelWhale from './pixel-whale/index.ts';

export function getCharacter(id = pixelWhale.id): CharacterDefinition | undefined {
  return id === pixelWhale.id ? pixelWhale : undefined;
}
