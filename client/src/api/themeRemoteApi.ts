// The signed-in user's themes in Supabase, including syncing the built-in default themes
// (RIV-025: split out of authApi.js, re-exported from it). ./themeApi.js routes between these
// remote themes and the guest's local (IndexedDB) themes.
import type { PostgrestError } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import {
  DEFAULT_THEME_REPLACEMENTS,
  DEPRECATED_DEFAULT_THEME_NAMES,
  getDefaultThemes,
  THEME_VISUAL_FIELDS,
} from '../themeCatalog.js';
import type { Tables, TablesUpdate } from '../types/database';
import { normalizeGradientRecipe } from '../utils/themeGradientRecipe.js';
import { getAppUserId } from './core/appUser';
import { asRecord, type JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import { getToken, type ApiError } from './core/session';

type ThemeRow = Tables<'themes'>;
const THEME_NOT_FOUND_MESSAGE = 'Theme not found';

const createApiError = (message: string, status = 500): ApiError => {
  const err: ApiError = new Error(message);
  err.status = status;
  return err;
};

const throwThemeNotFound = (): never => {
  throw createApiError(THEME_NOT_FOUND_MESSAGE, 404);
};

const normalizeThemeRow = (theme: ThemeRow) => {
  const isDefaultTheme = Boolean(theme.is_default);
  const recipe = normalizeGradientRecipe(theme);
  return {
    ...theme,
    font_family_display: theme.font_family_display || 'Cormorant Garamond',
    font_family_body: theme.font_family_body || 'Lora',
    effect_preset: theme.effect_preset || (isDefaultTheme ? 'auto' : 'none'),
    effect_intensity: theme.effect_intensity || (isDefaultTheme ? 'medium' : 'soft'),
    ...recipe,
  };
};

export type Theme = ReturnType<typeof normalizeThemeRow>;

const getSingleThemeRow = (
  data: ThemeRow | ThemeRow[] | null | undefined,
  { emptyMessage = THEME_NOT_FOUND_MESSAGE, multipleMessage = 'Unexpected theme response' } = {},
): Theme => {
  const rows = Array.isArray(data) ? data : data ? [data] : [];

  if (rows.length === 0) {
    if (emptyMessage === THEME_NOT_FOUND_MESSAGE) throwThemeNotFound();
    throw createApiError(emptyMessage);
  }
  if (rows.length > 1) {
    throw createApiError(multipleMessage);
  }
  return normalizeThemeRow(rows[0]);
};

const throwThemeMutationError = (error: PostgrestError): never => {
  if (
    error?.code === 'PGRST116'
    || /theme not found/i.test(error?.message || '')
    || /cannot coerce the result to a single json object/i.test(error?.message || '')
  ) {
    throwThemeNotFound();
  }
  return throwPostgrestError(error);
};

const isMissingActivateThemeRpcError = (error: PostgrestError) => {
  const message = error?.message || '';
  return error?.code === 'PGRST202'
    || /Could not find the function public\.activate_theme/i.test(message)
    || /function public\.activate_theme\(target_theme_id\) does not exist/i.test(message)
    || (/schema cache/i.test(message) && /activate_theme/i.test(message));
};

const activateThemeViaDirectUpdate = async (id: number) => {
  const userId = await getAppUserId();
  const { data: existingRows, error: existingError } = await supabase
    .from('themes')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId);
  if (existingError) throwThemeMutationError(existingError);

  const existingTheme = getSingleThemeRow(existingRows);

  const { error: deactivateError } = await supabase
    .from('themes')
    .update({ is_active: 0 })
    .eq('user_id', userId)
    .neq('id', id);
  if (deactivateError) throwThemeMutationError(deactivateError);

  const { data: activatedRows, error: activateError } = await supabase
    .from('themes')
    .update({ is_active: 1 })
    .eq('id', id)
    .eq('user_id', userId)
    .select();
  if (activateError) throwThemeMutationError(activateError);

  return getSingleThemeRow(activatedRows, {
    emptyMessage: existingTheme ? 'Failed to activate theme' : THEME_NOT_FOUND_MESSAGE,
  });
};

type ThemePreset = ReturnType<typeof getDefaultThemes>[number];

/** A catalog theme's columns (every catalog entry defines all of them; see themeCatalog.js). */
const presetColumns = (preset: ThemePreset) => {
  const source = asRecord(preset);
  const text = (key: string) => String(source[key] ?? '');
  const optionalText = (key: string) => (typeof source[key] === 'string' ? String(source[key]) : null);
  return {
    name: text('name'),
    bg_color: text('bg_color'),
    surface_color: text('surface_color'),
    text_color: text('text_color'),
    secondary_text_color: text('secondary_text_color'),
    border_color: text('border_color'),
    accent_color: text('accent_color'),
    font_family_display: optionalText('font_family_display'),
    font_family_body: optionalText('font_family_body'),
    effect_preset: optionalText('effect_preset'),
    effect_intensity: optionalText('effect_intensity'),
    background_style: optionalText('background_style'),
    gradient_colors: Array.isArray(source.gradient_colors) ? source.gradient_colors.map(String) : null,
    gradient_angle: typeof source.gradient_angle === 'number' ? source.gradient_angle : null,
    gradient_intensity: optionalText('gradient_intensity'),
  };
};

const comparable = (value: unknown) => (Array.isArray(value) ? JSON.stringify(value) : (value || null));

export const activateTheme = async (id: number) => {
  const { data, error } = await supabase.rpc('activate_theme', { target_theme_id: id });
  if (error) {
    if (isMissingActivateThemeRpcError(error)) {
      return activateThemeViaDirectUpdate(id);
    }
    throwThemeMutationError(error);
  }
  return getSingleThemeRow(data);
};

export const getThemes = async () => {
  const defaultThemeOrder = new Map(getDefaultThemes().map((theme, index) => [theme.name, index]));
  const orderOf = (name: string) => defaultThemeOrder.get(name) ?? Number.MAX_SAFE_INTEGER;
  const sortThemes = (themes: Theme[]) => (themes || []).sort((left, right) => {
    const defaultDelta = Number(right.is_default) - Number(left.is_default);
    if (defaultDelta !== 0) return defaultDelta;
    if (left.is_default && right.is_default) {
      const leftOrder = orderOf(left.name);
      const rightOrder = orderOf(right.name);
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    }
    return (left.name || '').localeCompare(right.name || '');
  });

  const selectThemes = async () => {
    const { data, error } = await supabase.from('themes').select('*');
    if (error) throwPostgrestError(error);
    return (data || []).map(normalizeThemeRow);
  };

  const migrateDeprecatedDefaultThemes = async (themes: Theme[]) => {
    if (!getToken()) return false;

    const deprecatedThemes = themes.filter((theme) => theme.is_default && DEPRECATED_DEFAULT_THEME_NAMES.includes(theme.name));
    const deprecatedThemeIds = deprecatedThemes.map((theme) => theme.id).filter(Boolean);
    if (deprecatedThemeIds.length === 0) return false;

    const activeDeprecatedTheme = deprecatedThemes.find((theme) => theme.is_active);
    const replacements: Record<string, string> = DEFAULT_THEME_REPLACEMENTS;
    const replacementName = activeDeprecatedTheme ? replacements[activeDeprecatedTheme.name] : null;
    const replacementTheme = replacementName
      ? themes.find((theme) => theme.is_default && theme.name === replacementName)
      : null;

    if (replacementTheme?.id) {
      await activateTheme(replacementTheme.id);
    }

    const { error } = await supabase.from('themes').delete().in('id', deprecatedThemeIds);
    if (error) throwPostgrestError(error);
    return true;
  };

  const syncDefaultThemes = async (themes: Theme[]) => {
    if (!getToken()) return false;

    const existingDefaults = new Map(themes.filter((theme) => theme.is_default).map((theme) => [theme.name, theme]));
    const userId = await getAppUserId();
    let didMutate = false;

    for (const preset of getDefaultThemes()) {
      const existing = existingDefaults.get(preset.name);

      if (!existing) {
        const { error } = await supabase.from('themes').insert({ ...presetColumns(preset), is_default: 1, user_id: userId, is_active: 0 });
        if (error) throwPostgrestError(error);
        didMutate = true;
        continue;
      }

      // A built-in theme whose visual fields drifted from the catalog is rewritten with the
      // catalog's visual fields (the old code wrote only the differing ones; same end state).
      const existingRecord: JsonRecord = asRecord(existing);
      const presetRecord: JsonRecord = asRecord(preset);
      const visualDrift = THEME_VISUAL_FIELDS.some((field) => comparable(existingRecord[field]) !== comparable(presetRecord[field]));
      const { name: _name, ...visualColumns } = presetColumns(preset);
      const updates: TablesUpdate<'themes'> = visualDrift ? visualColumns : {};
      if (!existing.is_default) updates.is_default = 1;
      if (Object.keys(updates).length === 0) continue;

      const { error } = await supabase.from('themes').update(updates).eq('id', existing.id);
      if (error) throwPostgrestError(error);
      didMutate = true;
    }

    return didMutate;
  };

  const repairMissingActiveTheme = async (themes: Theme[]) => {
    if (!getToken() || !themes?.length || themes.some((theme) => theme.is_active)) return false;

    const fallbackTheme = themes.find((theme) => theme.name === 'Riven' && theme.is_default)
      || themes.find((theme) => theme.is_default)
      || themes[0];
    if (!fallbackTheme?.id) return false;

    await activateTheme(fallbackTheme.id);
    return true;
  };

  let themes = await selectThemes();
  if (await syncDefaultThemes(themes)) themes = await selectThemes();
  if (await migrateDeprecatedDefaultThemes(themes)) themes = await selectThemes();
  if (await repairMissingActiveTheme(themes)) themes = await selectThemes();

  return sortThemes(themes);
};

export type ThemeInput = {
  name?: string;
  bg_color?: string;
  surface_color?: string;
  text_color?: string;
  secondary_text_color?: string;
  border_color?: string;
  accent_color?: string;
  font_family_display?: string | null;
  font_family_body?: string | null;
  effect_preset?: string | null;
  effect_intensity?: string | null;
  background_style?: string | null;
  gradient_colors?: unknown;
  gradient_angle?: unknown;
  gradient_intensity?: string | null;
};

const gradientColorsOf = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);

/** A new theme needs its name and colors (NOT NULL columns). */
export type CreateThemeInput = ThemeInput & Required<Pick<ThemeInput,
  'name' | 'bg_color' | 'surface_color' | 'text_color' | 'secondary_text_color' | 'border_color' | 'accent_color'>>;

export const createTheme = async (themeData: CreateThemeInput) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('themes')
    .insert({
      user_id: userId,
      name: themeData.name,
      bg_color: themeData.bg_color,
      surface_color: themeData.surface_color,
      text_color: themeData.text_color,
      secondary_text_color: themeData.secondary_text_color,
      border_color: themeData.border_color,
      accent_color: themeData.accent_color,
      font_family_display: themeData.font_family_display || 'Cormorant Garamond',
      font_family_body: themeData.font_family_body || 'Lora',
      effect_preset: themeData.effect_preset || 'none',
      effect_intensity: themeData.effect_intensity || 'soft',
      background_style: themeData.background_style || 'solid',
      gradient_colors: gradientColorsOf(themeData.gradient_colors),
      gradient_angle: Number.isFinite(Number(themeData.gradient_angle)) ? Number(themeData.gradient_angle) : 135,
      gradient_intensity: themeData.gradient_intensity || 'medium',
      is_active: 0,
      is_default: 0,
    })
    .select();
  if (error) throwThemeMutationError(error);
  return getSingleThemeRow(data, { emptyMessage: 'Failed to save theme' });
};

export const updateTheme = async (id: number, themeData: ThemeInput) => {
  const userId = await getAppUserId();
  const updates: TablesUpdate<'themes'> = {};
  if (themeData.name !== undefined) updates.name = themeData.name;
  if (themeData.bg_color !== undefined) updates.bg_color = themeData.bg_color;
  if (themeData.surface_color !== undefined) updates.surface_color = themeData.surface_color;
  if (themeData.text_color !== undefined) updates.text_color = themeData.text_color;
  if (themeData.secondary_text_color !== undefined) updates.secondary_text_color = themeData.secondary_text_color;
  if (themeData.border_color !== undefined) updates.border_color = themeData.border_color;
  if (themeData.accent_color !== undefined) updates.accent_color = themeData.accent_color;
  if (themeData.font_family_display !== undefined) updates.font_family_display = themeData.font_family_display;
  if (themeData.font_family_body !== undefined) updates.font_family_body = themeData.font_family_body;
  if (themeData.effect_preset !== undefined) updates.effect_preset = themeData.effect_preset;
  if (themeData.effect_intensity !== undefined) updates.effect_intensity = themeData.effect_intensity;
  if (themeData.background_style !== undefined) updates.background_style = themeData.background_style;
  if (themeData.gradient_colors !== undefined) updates.gradient_colors = gradientColorsOf(themeData.gradient_colors);
  if (themeData.gradient_angle !== undefined) updates.gradient_angle = Number(themeData.gradient_angle);
  if (themeData.gradient_intensity !== undefined) updates.gradient_intensity = themeData.gradient_intensity;

  const { data, error } = await supabase
    .from('themes')
    .update(updates)
    .eq('id', id)
    .eq('user_id', userId)
    .select();
  if (error) throwThemeMutationError(error);
  return getSingleThemeRow(data);
};

export const deleteTheme = async (id: number) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('themes')
    .delete()
    .eq('id', id)
    .eq('user_id', userId)
    .select('id');
  if (error) throwThemeMutationError(error);
  if (!Array.isArray(data) || data.length === 0) {
    throwThemeNotFound();
  }
  return { message: 'Theme deleted' };
};
