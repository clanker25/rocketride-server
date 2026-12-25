// =============================================================================
// MIT License
// Copyright (c) 2026 Aparavi Software AG
// =============================================================================

// =============================================================================
// SETTINGS MIRROR (webview side) — the Settings page's value stores
// =============================================================================
//
// The cloud's SettingsProvider reads committed values straight out of
// WorkspaceContext (the store lives in its process). This webview has no
// WorkspaceProvider — THE WorkspaceStore lives in the extension host — so the
// page reads the same state over the bus instead: per-partition retained
// `shell:settings:*` topics (published by the ext host's prefs mirror),
// merged across every OWNER partition the registry names; writes ride
// `shell.updateSetting`.
//
// Optimistic the way the prefs mirror is: a write lands in the local copy
// immediately and the manager's republish confirms (or corrects) it.
// =============================================================================

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { IPrefsBus } from 'shell';
import { settingsTopic } from 'shell';
import { settingStoreOf, SHELL_SECTION_ID } from 'shell';
import type { SettingsRegistry, RegistryEntry } from 'shell';
import { appPartition, SHELL_PARTITION } from 'shell';
import type { SettingValue } from 'shell';

/**
 * Mirrors the workspace-resident setting overrides for every partition the
 * registry's entries route to, and routes writes the way the cloud's
 * WorkspaceContext does (owner partition, default-equal values reset).
 *
 * @param bus - The realm's connection manager (retained subscribe + emitOp).
 * @param registry - The built settings registry (owners name the partitions).
 * @returns Merged committed overrides + the partition-routed write.
 */
export function useMirroredWorkspaceSettings(bus: IPrefsBus, registry: SettingsRegistry): {
	overrides: Record<string, SettingValue>;
	updateSetting: (key: string, value: SettingValue | undefined) => void;
} {
	// Key → registry entry, for partition routing (owner + store).
	const entries = useMemo(() => {
		const map = new Map<string, RegistryEntry>();
		for (const section of registry.sections) {
			for (const entry of section.entries) {
				if (!map.has(entry.key)) map.set(entry.key, entry);
			}
		}
		return map;
	}, [registry]);

	/** The owning partition of one non-host entry (the cloud's routing rule). */
	const partitionOf = useCallback((entry: RegistryEntry): string => {
		const store = settingStoreOf(entry.schema);
		return store === 'user' || entry.owner === SHELL_SECTION_ID ? SHELL_PARTITION : appPartition(entry.owner);
	}, []);

	// Every partition any entry routes to — these are the topics to mirror.
	const partitions = useMemo(() => {
		const set = new Set<string>([SHELL_PARTITION]);
		for (const entry of entries.values()) {
			if (settingStoreOf(entry.schema) === 'host') set.add(partitionOf(entry));
		}
		return [...set].sort();
	}, [entries, partitionOf]);

	const [byPartition, setByPartition] = useState<Record<string, Record<string, SettingValue>>>({});

	// `.join()` keys the effect on the partition SET — the memo above already
	// reuses the array identity only per registry build.
	const partitionsKey = partitions.join('\0');
	useEffect(() => {
		const offs = partitions.map((partition) =>
			bus.subscribe(settingsTopic(partition), (snapshot) => {
				setByPartition((prev) => ({ ...prev, [partition]: { ...((snapshot as Record<string, SettingValue>) ?? {}) } }));
			})
		);
		// Subscribe FIRST, then declare — a publish answering the attach must
		// not land before there is anyone to receive it (prefs-mirror rule).
		for (const partition of partitions) bus.emitOp('shell.settings.attach', { partition });
		return () => offs.forEach((off) => off());
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [bus, partitionsKey]);

	// Merged committed view. Owner partitions are disjoint by construction
	// (first-wins ownership routes each key to exactly one partition), so the
	// spread order cannot matter.
	const overrides = useMemo(() => Object.assign({}, ...partitions.map((p) => byPartition[p] ?? {})) as Record<string, SettingValue>, [partitions, byPartition]);

	const updateSetting = useCallback((key: string, value: SettingValue | undefined) => {
		const entry = entries.get(key);
		if (!entry) {
			console.warn(`[Settings] updateSetting: unknown setting key '${key}' (no registry entry — not persisted)`);
			return;
		}
		if (settingStoreOf(entry.schema) === 'host') {
			console.warn(`[Settings] updateSetting: '${key}' is host-scoped — the host adapter owns it`);
			return;
		}
		const partition = partitionOf(entry);
		// Equal to the declared default → remove the override entirely.
		const next = value !== undefined && value === registry.defaults[key] ? undefined : value;
		// Optimistic: the page's committed view reflects the write now; the
		// ext host's republish on this partition's topic confirms it.
		setByPartition((prev) => {
			const bag = { ...(prev[partition] ?? {}) };
			if (next === undefined) delete bag[key];
			else bag[key] = next;
			return { ...prev, [partition]: bag };
		});
		bus.emitOp('shell.updateSetting', { partition, key, value: next });
	}, [bus, entries, partitionOf, registry]);

	return { overrides, updateSetting };
}

