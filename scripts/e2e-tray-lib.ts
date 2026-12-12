/**
 * Session-bus helpers for the tray end-to-end scripts (`e2e-tray.ts`, `e2e-app.ts`): finding the app's
 * StatusNotifierItem, reading its icon, quitting through its dbusmenu, closing its window.
 */
import { join } from 'node:path';

import { Schema } from 'effect';

import type { Harness } from './e2e-lib.ts';
import { log } from './e2e-lib.ts';

const WATCHER = ['org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher', 'org.kde.StatusNotifierWatcher'] as const;
const ITEM = 'org.kde.StatusNotifierItem';
const DBUSMENU = 'com.canonical.dbusmenu';

export interface TrayItem {
  readonly service: string;
  readonly path: string;
}

/** The id of the menu item labelled Quit in a dbusmenu layout as busctl's JSON text (`[id,{...,"label":...}`). */
const quitId = (layoutJson: string): number | undefined => {
  const match = /\[(\d+),\{[^[\]]*?"label":\{"type":"s","data":"_?Quit"\}/.exec(layoutJson);
  return match?.[1] === undefined ? undefined : Number(match[1]);
};

export const makeTray = (h: Harness) => {
  const busctl = (args: ReadonlyArray<string>, allowFail = false) =>
    h.run(['busctl', '--user', ...args], { allowFail });

  /** `busctl --json=short` output: its `data` field decoded with `schema`. */
  const busData = async <S extends Schema.Codec<unknown, unknown>>(
    args: ReadonlyArray<string>,
    schema: S,
  ): Promise<S['Type']> => {
    const text = await busctl(['--json=short', ...args]);
    const wrapped = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Unknown }))(JSON.parse(text));
    return Schema.decodeUnknownSync(schema)(wrapped.data);
  };

  /** The bus names (unique and well known) whose connection belongs to process `pid`. */
  const namesOf = async (pid: number): Promise<ReadonlyArray<string>> => {
    const out = await busctl(['list', '--no-legend', '--no-pager'], true);
    return out
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .flatMap((cols) => (cols[1] === String(pid) && cols[0] !== undefined ? [cols[0]] : []));
  };

  /** The app's item among the watcher's registered items: the one whose bus name belongs to the app's pid. */
  const findItem = async (pid: number): Promise<TrayItem | undefined> => {
    let registered: ReadonlyArray<string>;
    try {
      registered = await busData(
        ['get-property', ...WATCHER, 'RegisteredStatusNotifierItems'],
        Schema.Array(Schema.String),
      );
    } catch {
      return undefined;
    }
    const mine = new Set(await namesOf(pid));
    for (const entry of registered) {
      const slash = entry.indexOf('/');
      const service = slash === -1 ? entry : entry.slice(0, slash);
      const path = slash === -1 ? '/StatusNotifierItem' : entry.slice(slash);
      if (mine.has(service) || service.includes(`-${pid}-`)) {
        return { service, path };
      }
    }
    return undefined;
  };

  const stringProperty = (item: TrayItem, name: string) =>
    busData(['get-property', item.service, item.path, ITEM, name], Schema.String).catch(() => '');

  /**
   * A string that changes when the item's icon changes. The app's tray library gives each icon a new name
   * (`tray-icon-main-<n>`) in a temporary theme folder, so the name alone changes even when the picture does not:
   * hash the image file the name points at (falling back to the name when it is not on disk).
   */
  const iconOf = async (item: TrayItem): Promise<string> => {
    const name = await stringProperty(item, 'IconName');
    const folder = await stringProperty(item, 'IconThemePath');
    for (const ext of ['png', 'svg']) {
      const file = Bun.file(join(folder, `${name}.${ext}`));
      if (folder !== '' && (await file.exists())) {
        return String(Bun.hash(await file.arrayBuffer()));
      }
    }
    return name;
  };

  /** Clicks the tray menu's Quit through the item's com.canonical.dbusmenu `Event`. */
  const quitFromTray = async (item: TrayItem) => {
    const menuPath = await busData(['get-property', item.service, item.path, ITEM, 'Menu'], Schema.String);
    await busctl(['call', item.service, menuPath, DBUSMENU, 'AboutToShow', 'i', '0'], true);
    const layout = await busctl([
      '--json=short',
      '--',
      'call',
      item.service,
      menuPath,
      DBUSMENU,
      'GetLayout',
      'iias',
      '0',
      '-1',
      '0',
    ]);
    const id = quitId(layout);
    if (id === undefined) {
      throw new Error(`no Quit item in the tray menu: ${layout}`);
    }
    log(`clicking Quit (menu item ${id}) in the tray menu`);
    await busctl(['call', item.service, menuPath, DBUSMENU, 'Event', 'isvu', String(id), 'clicked', 'i', '0', '0']);
  };

  const hyprClose = async (pid: number) => {
    // Hyprland 0.56 takes Lua dispatchers; older versions take `closewindow pid:<pid>`.
    const lua = await h.run(['hyprctl', 'dispatch', `hl.dsp.window.close({ window = "pid:${pid}" })`], {
      allowFail: true,
    });
    if (!lua.startsWith('ok')) {
      await h.run(['hyprctl', 'dispatch', 'closewindow', `pid:${pid}`]);
    }
  };

  return { namesOf, findItem, iconOf, quitFromTray, hyprClose };
};
