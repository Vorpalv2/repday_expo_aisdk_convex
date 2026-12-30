import { Platform, type ImageStyle } from 'react-native';
import type { WorkoutTheme } from '../backend/contracts';

/**
 * Exercise JPGs and GIFs from the dataset ship on solid #ffffff backgrounds.
 * On web, CSS blend modes make the white background vanish cleanly into every theme:
 * - light:     no filter (surface is already #ffffff)
 * - platinum:  mixBlendMode: 'multiply' (pure white becomes transparent over porcelain)
 * - cyberpunk: mixBlendMode: 'multiply' (pure white becomes transparent over yellow)
 * - dark:      filter: 'invert(1) hue-rotate(180deg)' + mixBlendMode: 'lighten'
 *              (pure white -> pure black -> transparent on dark cards; black linework -> white;
 *               muscle highlight hues stay accurate via 180deg hue rotation)
 */
export function exerciseMediaImageStyle(theme: WorkoutTheme): ImageStyle {
  if (Platform.OS !== 'web' || theme === 'light') return {};
  if (theme === 'dark') {
    return {
      filter: 'invert(1) hue-rotate(180deg) contrast(1.06)',
      mixBlendMode: 'lighten',
    } as unknown as ImageStyle;
  }
  return {
    mixBlendMode: 'multiply',
  } as unknown as ImageStyle;
}
