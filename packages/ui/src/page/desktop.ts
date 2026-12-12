import type { PsResponse } from '@rigs/api/schemas';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isPermissionGranted, onAction, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { useEffect, useRef } from 'react';
import type { UserMailResponse } from '../api.ts';
import { hashOf } from './link.ts';
import type { Target } from './link.ts';
import { arrived, needsOf } from './needs.ts';
import type { Need } from './needs.ts';
import { seatNotice } from './notice.ts';

type Mail = typeof UserMailResponse.Type;

/** Where a need leads in the page. */
export const targetOf = (need: Need): Target =>
  need.kind === 'mail' ? { kind: 'mail', id: need.id } : { kind: 'seat', seat: need.seat };

/** The notification for a need: the seat name and its state, or the sender and the first line of the mail. */
export const notificationOf = (need: Need, mail: Mail): { readonly title: string; readonly body: string } => {
  if (need.kind === 'seat') {
    return { title: `${need.seat} is ${need.state}`, body: seatNotice(need.seat, need.state) ?? '' };
  }
  const message = mail.messages.find((m) => m.id === need.id);
  return { title: `Mail from ${need.sender}`, body: (message?.body ?? '').split('\n')[0] ?? '' };
};

const open = async (hash: string) => {
  const window = getCurrentWindow();
  await window.show();
  await window.unminimize();
  await window.setFocus();
  location.hash = hash;
};

/** In the desktop app, drives the tray icon and notifications from the polled seats and mail. Does nothing in a browser. */
export const useDesktop = (seats: PsResponse | undefined, mail: Mail | undefined): void => {
  const latest = useRef<ReadonlyArray<Need>>([]);
  const ready = useRef<Promise<boolean> | undefined>(undefined);
  const previous = useRef<ReadonlySet<string> | undefined>(undefined);
  const lit = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }
    let live = true;
    const unlisteners: Array<() => void> = [];
    ready.current = (async () => {
      try {
        const granted = (await isPermissionGranted()) || (await requestPermission()) === 'granted';
        const action = await onAction((notification) => {
          const hash: unknown = notification.notification?.extra?.['hash'];
          if (typeof hash === 'string') {
            void open(hash);
          }
        });
        const jump = await listen('rigs://jump', () => {
          const first = latest.current[0];
          if (first !== undefined) {
            void open(hashOf(targetOf(first)));
          }
        });
        if (live) {
          unlisteners.push(() => void action.unregister(), jump);
        } else {
          void action.unregister();
          jump();
        }
        return granted;
      } catch (error) {
        console.error(error);
        return false;
      }
    })();
    return () => {
      live = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, []);

  useEffect(() => {
    if (!isTauri() || seats === undefined || mail === undefined) {
      return;
    }
    const needs = needsOf(seats, mail);
    latest.current = needs;
    const wanted = needs.length > 0;
    if (lit.current !== wanted) {
      lit.current = wanted;
      void invoke('set_needs', { needs: wanted }).catch(console.error);
    }
    const fresh = arrived(previous.current, needs);
    previous.current = new Set(needs.map((need) => need.key));
    if (fresh.length > 0) {
      void ready.current?.then((granted) => {
        if (granted) {
          for (const need of fresh) {
            sendNotification({ ...notificationOf(need, mail), extra: { hash: hashOf(targetOf(need)) } });
          }
        }
      });
    }
  }, [seats, mail]);
};
