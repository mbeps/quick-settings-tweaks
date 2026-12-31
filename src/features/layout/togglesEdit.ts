import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import St from "gi://St";
import {
	QuickMenuToggle,
	QuickToggle,
} from "resource:///org/gnome/shell/ui/quickSettings.js";
import Global from "../../global.js";
import Logger from "../../libs/shared/logger.js";
import type Maid from "../../libs/shared/maid.js";
import { Drag } from "../../libs/shell/gesture.js";
import { ToggleOrderItem } from "../../libs/types/toggleOrderItem.js";

type EditableToggle = QuickToggle | QuickMenuToggle;

type ActiveMenuHost = {
	_activeMenu?: {
		isOpen: boolean;
		close: () => void;
	};
};

type HiddenEntry = {
	toggle: EditableToggle | null;
	rule: ToggleOrderItem;
	label: string;
};

/**
 * Bridge connecting `TogglesEditController` to `TogglesLayoutFeature`'s pagination state.
 */
export type EditPaginationBridge = {
	isPaginated: () => boolean;
	getCurrentPage: () => number;
	getPageCount: () => number;
	getMaxPerPage: () => number;
	getWrapAround: () => boolean;
	getOrientation: () => "vertical" | "horizontal";
	getActivePageToggles: () => EditableToggle[];
	getToggleRegionBounds: () => {
		x1: number;
		y1: number;
		x2: number;
		y2: number;
	} | null;
	setPage: (page: number) => void;
	refreshPagination: () => void;
};

const SWAP_COOLDOWN_US = 100_000;
const EDGE_PAGE_DWELL_MS = 550;
const EDGE_TRIGGER_PX = 28;
const FLIP_DURATION_MS = 160;
const GHOST_LIFT_SCALE = 1.04;
const GHOST_LIFT_MS = 100;
const GHOST_SETTLE_MS = 120;

const KNOWN_SYSTEM_CONSTRUCTORS = new Set([
	"NMWiredToggle",
	"NMWirelessToggle",
	"NMModemToggle",
	"NMBluetoothToggle",
	"NMVpnToggle",
	"BluetoothToggle",
	"PowerProfilesToggle",
	"NightLightToggle",
	"DarkModeToggle",
	"DoNotDisturbToggle",
	"KeyboardBrightnessToggle",
	"RfkillToggle",
	"RotationToggle",
	"DndQuickToggle",
]);

function isEditableToggle(child: Clutter.Actor): child is EditableToggle {
	return (
		(child instanceof QuickToggle || child instanceof QuickMenuToggle) &&
		child.constructor.name !== "BackgroundAppsToggle"
	);
}

/**
 * Serializes `ToggleOrderItem[]` into the `aa{sv}` `GLib.Variant` expected by GSettings.
 */
function serializeToggleOrder(list: ToggleOrderItem[]): GLib.Variant {
	const mapped = list.map((item) => {
		const out: Record<string, GLib.Variant> = {};
		for (const [key, value] of Object.entries(item)) {
			if (typeof value === "boolean") {
				out[key] = GLib.Variant.new_variant(GLib.Variant.new_boolean(value));
			} else if (typeof value === "string") {
				out[key] = GLib.Variant.new_variant(GLib.Variant.new_string(value));
			}
		}
		return out;
	});
	return new GLib.Variant("aa{sv}", mapped);
}

/**
 * Creates a `ToggleOrderItem` describing a live Quick Settings toggle.
 */
function createRuleForToggle(
	toggle: EditableToggle,
	hide: boolean,
): ToggleOrderItem {
	const constructorName = toggle.constructor.name;
	if (KNOWN_SYSTEM_CONSTRUCTORS.has(constructorName)) {
		return {
			isSystem: true,
			constructorName,
			hide,
		};
	}
	return {
		gtypeName: GObject.type_name_from_instance(
			toggle as unknown as GObject.TypeInstance,
		),
		constructorName,
		friendlyName: toggle.title || constructorName,
		titleRegex: "",
		hide,
	};
}

/**
 * Builds a lightweight visual clone of a Quick Settings toggle that follows the pointer
 * during drag-and-drop without mutating the original toggle or hitting `Clutter.Clone`
 * opacity mirroring quirks.
 */
function createDragGhost(toggle: EditableToggle): St.BoxLayout {
	const content = new St.BoxLayout({
		style_class: "quick-toggle-content",
		orientation: Clutter.Orientation.HORIZONTAL,
		x_expand: true,
		y_align: Clutter.ActorAlign.CENTER,
	});

	const toggleIcon = (toggle as unknown as { _icon?: St.Icon })._icon;
	const gicon = toggle.gicon ?? toggleIcon?.gicon ?? null;
	if (gicon) {
		content.add_child(
			new St.Icon({
				style_class: "quick-toggle-icon",
				gicon,
				y_align: Clutter.ActorAlign.CENTER,
			}),
		);
	} else if (toggleIcon?.icon_name) {
		content.add_child(
			new St.Icon({
				style_class: "quick-toggle-icon",
				icon_name: toggleIcon.icon_name,
				y_align: Clutter.ActorAlign.CENTER,
			}),
		);
	}

	const labelBox = new St.BoxLayout({
		orientation: Clutter.Orientation.VERTICAL,
		x_expand: true,
		y_align: Clutter.ActorAlign.CENTER,
	});
	labelBox.add_child(
		new St.Label({
			style_class: "quick-toggle-title",
			text: toggle.title || toggle.constructor.name,
			y_align: Clutter.ActorAlign.CENTER,
		}),
	);
	if (toggle.subtitle) {
		labelBox.add_child(
			new St.Label({
				style_class: "quick-toggle-subtitle",
				text: toggle.subtitle,
				y_align: Clutter.ActorAlign.CENTER,
			}),
		);
	}
	content.add_child(labelBox);

	if (toggle instanceof QuickMenuToggle && toggle.menuEnabled) {
		content.add_child(
			new St.Icon({
				style_class: "quick-toggle-arrow",
				icon_name: "go-next-symbolic",
				y_align: Clutter.ActorAlign.CENTER,
			}),
		);
	}

	const ghost = new St.BoxLayout({
		style_class: "quick-toggle button QSTWEAKS-edit-drag-ghost",
		orientation: Clutter.Orientation.HORIZONTAL,
		reactive: false,
		y_align: Clutter.ActorAlign.CENTER,
	});
	if (toggle.checked) {
		ghost.add_style_pseudo_class("checked");
	}
	ghost.add_child(content);
	ghost.set_size(Math.max(1, toggle.width), Math.max(1, toggle.height));
	ghost.set_pivot_point(0.5, 0.5);
	return ghost;
}

/**
 * Manages interactive in-panel Edit Mode for Quick Settings toggles:
 * adds a pen button next to the screenshot button, supports live floating
 * drag-and-drop reordering with FLIP animations, hiding tiles with overlay
 * `−` badges, and restoring hidden tiles from a compact tray below the grid.
 */
export class TogglesEditController {
	private maid: Maid;
	private getOrder: () => ToggleOrderItem[];
	private onEditStateChanged: (isEditing: boolean) => void;
	private pagination: EditPaginationBridge | null;

	private editButton: St.Button | null = null;
	private badgeOverlay: St.Widget | null = null;
	private hiddenTray: St.BoxLayout | null = null;
	private trayList: St.BoxLayout | null = null;
	private trayEmptyLabel: St.Label | null = null;

	private _isEditing = false;
	private dirty = false;
	private editSignalIds: Array<[GObject.Object, number]> = [];
	private flipConnections = new Map<EditableToggle, number>();
	private savedActions: Clutter.Action[] = [];
	private activeToggles: EditableToggle[] = [];
	private hiddenEntries: HiddenEntry[] = [];
	private badges = new Map<EditableToggle, St.Button>();
	private repositionIdleId: number | null = null;
	private edgePageTimeoutId: number | null = null;
	private edgePageDelta = 0;

	// Drag-and-drop state
	private pressCoords: [number, number] | null = null;
	private draggingToggle: EditableToggle | null = null;
	private dragGhost: St.BoxLayout | null = null;
	private settlingGhost: St.BoxLayout | null = null;
	private settlingSource: EditableToggle | null = null;
	private grabOffsetX = 0;
	private grabOffsetY = 0;
	private lastSwapTimeUs = 0;
	private dragActive = false;
	private activePressIsTouch = false;
	private activeTouchSequence: Clutter.EventSequence | null = null;

	constructor(
		maid: Maid,
		getOrder: () => ToggleOrderItem[],
		onEditStateChanged: (isEditing: boolean) => void,
		pagination?: EditPaginationBridge,
	) {
		this.maid = maid;
		this.getOrder = getOrder;
		this.onEditStateChanged = onEditStateChanged;
		this.pagination = pagination ?? null;
	}

	get isEditing(): boolean {
		return this._isEditing;
	}

	/**
	 * Refreshes visible remove badges when the active pagination page changes during edit mode.
	 */
	onPageChanged(): void {
		if (!this._isEditing || this.dragActive) return;
		this.scheduleRepositionBadges();
	}

	/**
	 * Injects the edit (pen) icon button next to the Screenshot button in the system items row.
	 */
	installButton(): void {
		Global.QuickSettingsSystemItem.then((systemItem) => {
			if (!systemItem?.child) return;
			const children = systemItem.child.get_children();
			const screenshotItem = children.find(
				(child) => child.constructor.name === "ScreenshotItem",
			);

			const button = new St.Button({
				style_class: "icon-button QSTWEAKS-edit-button",
				child: new St.Icon({ icon_name: "document-edit-symbolic" }),
				accessible_name: "Edit Quick Settings",
				toggle_mode: true,
				can_focus: true,
				y_align: Clutter.ActorAlign.CENTER,
			});
			this.editButton = button;
			systemItem.child.add_child(button);
			if (screenshotItem) {
				systemItem.child.set_child_above_sibling(button, screenshotItem);
			}
			this.maid.destroyJob(button, 10);

			this.maid.connectJob(button, "clicked", () => {
				if (this._isEditing) {
					this.exitEditMode(true);
				} else {
					this.enterEditMode();
				}
			});
			this.maid.connectJob(Global.QuickSettingsMenu, "menu-closed", () => {
				if (this._isEditing) {
					this.exitEditMode(true);
				}
			});
		}).catch(Logger.error);
	}

	/**
	 * Cleans up edit mode immediately without committing if the extension unloads mid-edit.
	 */
	dispose(): void {
		if (this._isEditing) {
			this.exitEditMode(false);
		}
		this.editButton = null;
	}

	private setButtonVisual(editing: boolean): void {
		if (!this.editButton) return;
		this.editButton.checked = editing;
		const icon = this.editButton.child as St.Icon | null;
		if (icon) {
			icon.icon_name = editing
				? "object-select-symbolic"
				: "document-edit-symbolic";
		}
	}

	private enterEditMode(): void {
		if (this._isEditing) return;
		this._isEditing = true;
		this.dirty = false;
		this.setButtonVisual(true);

		const activeMenu = (Global.QuickSettingsMenu as unknown as ActiveMenuHost)
			._activeMenu;
		if (activeMenu?.isOpen) {
			activeMenu.close();
		}

		const grid = Global.QuickSettingsGrid;
		const order = this.getOrder();
		this.activeToggles = [];
		this.hiddenEntries = [];

		const matchedRules = new Set<ToggleOrderItem>();
		for (const child of grid.get_children()) {
			if (!isEditableToggle(child)) continue;
			const matchingRule = order.find(
				(item) => !item.nonOrdered && ToggleOrderItem.toggleMatch(item, child),
			);
			if (matchingRule) matchedRules.add(matchingRule);

			if (child.visible) {
				this.activeToggles.push(child);
				this.prepareTileForEditing(child);
			} else if (matchingRule?.hide) {
				this.hiddenEntries.push({
					toggle: child,
					rule: matchingRule,
					label:
						matchingRule.friendlyName || child.title || child.constructor.name,
				});
			}
		}

		for (const rule of order) {
			if (rule.nonOrdered || !rule.hide || matchedRules.has(rule)) continue;
			this.hiddenEntries.push({
				toggle: null,
				rule,
				label:
					rule.friendlyName || rule.constructorName || rule.gtypeName || "Hidden",
			});
		}

		this.createBadgeOverlay();
		this.createHiddenTray();
		this.rebuildBadges();
		this.rebuildHiddenTray();

		this.editSignalIds.push([
			Global.QuickSettingsMenu._boxPointer,
			Global.QuickSettingsMenu._boxPointer.connect(
				"captured-event",
				this.onCapturedEvent.bind(this),
			),
		]);
		this.editSignalIds.push([
			grid,
			grid.connect("notify::allocation", () => this.scheduleRepositionBadges()),
		]);
		this.editSignalIds.push([
			Global.QuickSettingsBox,
			Global.QuickSettingsBox.connect("notify::allocation", () =>
				this.scheduleRepositionBadges(),
			),
		]);

		this.onEditStateChanged(true);
		grid.queue_relayout();
		this.scheduleRepositionBadges();
	}

	private exitEditMode(commit: boolean): void {
		if (!this._isEditing) return;
		this._isEditing = false;
		this.setButtonVisual(false);
		this.cleanupSettlingGhost();
		this.clearFlipConnections();
		this.clearDragState();

		if (this.repositionIdleId !== null) {
			GLib.source_remove(this.repositionIdleId);
			this.repositionIdleId = null;
		}

		for (const [obj, id] of this.editSignalIds) {
			try {
				obj.disconnect(id);
			} catch {
				// Actor may already be destroyed during shell teardown
			}
		}
		this.editSignalIds = [];

		this.restoreAllActions();
		const isPaginated = this.pagination?.isPaginated() ?? false;
		for (const toggle of this.activeToggles) {
			toggle.remove_all_transitions();
			toggle.translation_x = 0;
			toggle.translation_y = 0;
			if (!isPaginated) {
				toggle.opacity = 255;
			}
			toggle.remove_style_class_name("QSTWEAKS-edit-tile");
			toggle.remove_style_class_name("QSTWEAKS-edit-drag-placeholder");
		}
		for (const entry of this.hiddenEntries) {
			entry.toggle?.remove_style_class_name("QSTWEAKS-edit-tile");
		}

		this.badges.clear();
		this.badgeOverlay?.destroy();
		this.badgeOverlay = null;
		this.hiddenTray?.destroy();
		this.hiddenTray = null;
		this.trayList = null;
		this.trayEmptyLabel = null;

		const shouldPersist = commit && this.dirty;
		const finalActive = [...this.activeToggles];
		const finalHidden = [...this.hiddenEntries];
		this.activeToggles = [];
		this.hiddenEntries = [];
		this.dirty = false;

		this.onEditStateChanged(false);
		Global.QuickSettingsGrid?.queue_relayout();

		if (shouldPersist) {
			this.persistChanges(finalActive, finalHidden);
		}
	}

	private prepareTileForEditing(toggle: EditableToggle): void {
		if (!this.pagination?.isPaginated()) {
			toggle.remove_all_transitions();
			toggle.remove_clip();
			toggle.opacity = 255;
			toggle.reactive = true;
			toggle.translation_x = 0;
			toggle.translation_y = 0;
		}
		toggle.add_style_class_name("QSTWEAKS-edit-tile");
		toggle.remove_style_pseudo_class("active");
		toggle.remove_style_pseudo_class("focus");
		for (const action of toggle.get_actions()) {
			if (action.enabled) {
				action.enabled = false;
				this.savedActions.push(action);
			}
		}
	}

	private restoreAllActions(): void {
		for (const action of this.savedActions) {
			action.enabled = true;
		}
		this.savedActions = [];
	}

	private createBadgeOverlay(): void {
		const overlay = new St.Widget({
			layout_manager: new Clutter.FixedLayout(),
			reactive: false,
			x_expand: true,
			y_expand: true,
		});
		this.badgeOverlay = overlay;
		Global.QuickSettingsMenu.actor.add_child(overlay);
	}

	private createHiddenTray(): void {
		const tray = new St.BoxLayout({
			style_class: "QSTWEAKS-edit-tray",
			orientation: Clutter.Orientation.VERTICAL,
			x_expand: true,
		});
		const title = new St.Label({
			style_class: "QSTWEAKS-edit-tray-title",
			text: "Hidden Tiles",
		});
		const emptyLabel = new St.Label({
			style_class: "QSTWEAKS-edit-tray-empty",
			text: "No hidden tiles. Click − on a tile above to hide it.",
		});
		const list = new St.BoxLayout({
			style_class: "QSTWEAKS-edit-tray-list",
			orientation: Clutter.Orientation.VERTICAL,
			x_expand: true,
		});

		tray.add_child(title);
		tray.add_child(emptyLabel);
		tray.add_child(list);

		this.hiddenTray = tray;
		this.trayEmptyLabel = emptyLabel;
		this.trayList = list;
		Global.QuickSettingsBox.add_child(tray);
	}

	private rebuildBadges(): void {
		if (!this.badgeOverlay) return;
		for (const badge of this.badges.values()) {
			badge.destroy();
		}
		this.badges.clear();

		for (const toggle of this.activeToggles) {
			const badge = new St.Button({
				style_class: "QSTWEAKS-edit-remove-badge",
				child: new St.Icon({ icon_name: "list-remove-symbolic" }),
				accessible_name: `Hide ${toggle.title || toggle.constructor.name}`,
				reactive: true,
				can_focus: true,
			});
			badge.connect("clicked", () => this.hideToggle(toggle));
			this.badgeOverlay.add_child(badge);
			this.badges.set(toggle, badge);
		}
		this.scheduleRepositionBadges();
	}

	private setBadgesVisible(visible: boolean): void {
		for (const badge of this.badges.values()) {
			badge.visible = visible;
		}
	}

	private scheduleRepositionBadges(): void {
		if (!this._isEditing || this.dragActive || this.repositionIdleId !== null) {
			return;
		}
		this.repositionIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this.repositionIdleId = null;
			this.repositionBadgesNow();
			return GLib.SOURCE_REMOVE;
		});
	}

	private repositionBadgesNow(): void {
		if (!this._isEditing || !this.badgeOverlay || this.dragActive) return;
		const [ox, oy] = Global.QuickSettingsMenu.actor.get_transformed_position();
		const activePageSet = this.pagination?.isPaginated()
			? new Set(this.pagination.getActivePageToggles())
			: null;
		for (const [toggle, badge] of this.badges) {
			if (!toggle.visible || (activePageSet && !activePageSet.has(toggle))) {
				badge.visible = false;
				continue;
			}
			const [tx, ty] = toggle.get_transformed_position();
			const tw = toggle.width;
			if (tw <= 0) {
				badge.visible = false;
				continue;
			}
			const [, bw] = badge.get_preferred_width(-1);
			const [, bh] = badge.get_preferred_height(-1);
			badge.visible = true;
			badge.set_position(
				Math.round(tx - ox + tw - bw * 0.75),
				Math.round(ty - oy - bh * 0.25),
			);
		}
	}

	private rebuildHiddenTray(): void {
		if (!this.trayList || !this.trayEmptyLabel) return;
		this.trayList.destroy_all_children();
		const hasHidden = this.hiddenEntries.length > 0;
		this.trayEmptyLabel.visible = !hasHidden;
		this.trayList.visible = hasHidden;

		for (const entry of this.hiddenEntries) {
			const chipContent = new St.BoxLayout({
				orientation: Clutter.Orientation.HORIZONTAL,
				y_align: Clutter.ActorAlign.CENTER,
			});
			chipContent.add_child(new St.Icon({ icon_name: "list-add-symbolic" }));
			chipContent.add_child(
				new St.Label({
					text: entry.label,
					y_align: Clutter.ActorAlign.CENTER,
				}),
			);

			const chip = new St.Button({
				style_class: "QSTWEAKS-edit-tray-chip",
				child: chipContent,
				x_align: Clutter.ActorAlign.START,
				reactive: true,
				can_focus: true,
			});
			chip.connect("clicked", () => this.showHiddenEntry(entry));
			this.trayList.add_child(chip);
		}
	}

	private hideToggle(toggle: EditableToggle): void {
		const idx = this.activeToggles.indexOf(toggle);
		if (idx === -1) return;
		this.activeToggles.splice(idx, 1);
		toggle.visible = false;
		toggle.remove_style_class_name("QSTWEAKS-edit-tile");

		const rule =
			this.getOrder().find(
				(item) => !item.nonOrdered && ToggleOrderItem.toggleMatch(item, toggle),
			) ?? createRuleForToggle(toggle, true);
		this.hiddenEntries.push({
			toggle,
			rule: { ...rule, hide: true },
			label: rule.friendlyName || toggle.title || toggle.constructor.name,
		});
		this.dirty = true;

		this.rebuildBadges();
		this.rebuildHiddenTray();
		this.pagination?.refreshPagination();
		Global.QuickSettingsGrid.queue_relayout();
	}

	private showHiddenEntry(entry: HiddenEntry): void {
		const idx = this.hiddenEntries.indexOf(entry);
		if (idx === -1) return;
		this.hiddenEntries.splice(idx, 1);
		this.dirty = true;

		if (entry.toggle) {
			entry.toggle.visible = true;
			this.activeToggles.push(entry.toggle);
			this.prepareTileForEditing(entry.toggle);
			const last = this.activeToggles[this.activeToggles.length - 2];
			if (last) {
				Global.QuickSettingsGrid.set_child_above_sibling(entry.toggle, last);
			}
		}

		this.pagination?.refreshPagination();
		if (entry.toggle && this.pagination?.isPaginated()) {
			const lastPage = Math.max(0, this.pagination.getPageCount() - 1);
			this.pagination.setPage(lastPage);
		}
		this.rebuildBadges();
		this.rebuildHiddenTray();
		Global.QuickSettingsGrid.queue_relayout();
	}

	private isPointInsideBadge(x: number, y: number): boolean {
		let actor: Clutter.Actor | null = global.stage.get_actor_at_pos(
			Clutter.PickMode.REACTIVE,
			x,
			y,
		);
		while (actor) {
			if (
				actor instanceof St.Widget &&
				actor.has_style_class_name("QSTWEAKS-edit-remove-badge")
			) {
				return true;
			}
			actor = actor.get_parent();
		}
		return false;
	}

	/**
	 * Hit-tests active tiles using untranslated layout allocation bounds so the floating
	 * drag ghost and in-flight FLIP transitions never interfere with target detection.
	 */
	private findToggleByAllocation(x: number, y: number): EditableToggle | null {
		const [gx, gy] = Global.QuickSettingsGrid.get_transformed_position();
		const lx = x - gx;
		const ly = y - gy;
		const candidates = this.pagination?.isPaginated()
			? this.pagination.getActivePageToggles()
			: this.activeToggles;
		for (const toggle of candidates) {
			if (!toggle.visible) continue;
			const alloc = toggle.get_allocation_box();
			if (alloc.x2 <= alloc.x1 || alloc.y2 <= alloc.y1) continue;
			if (lx >= alloc.x1 && lx <= alloc.x2 && ly >= alloc.y1 && ly <= alloc.y2) {
				return toggle;
			}
		}
		return null;
	}

	private onCapturedEvent(
		_actor: Clutter.Actor,
		event: Clutter.Event,
	): boolean {
		if (!this._isEditing) return Clutter.EVENT_PROPAGATE;
		const type = event.type();
		const [x, y] = event.get_coords();

		if (
			type === Clutter.EventType.BUTTON_PRESS ||
			type === Clutter.EventType.TOUCH_BEGIN
		) {
			if (
				type === Clutter.EventType.BUTTON_PRESS &&
				(event.is_pointer_emulated() ||
					event.get_button() !== Clutter.BUTTON_PRIMARY)
			) {
				return Clutter.EVENT_PROPAGATE;
			}
			if (this.pressCoords !== null || this.isPointInsideBadge(x, y)) {
				return Clutter.EVENT_PROPAGATE;
			}
			const toggle = this.findToggleByAllocation(x, y);
			if (!toggle) return Clutter.EVENT_PROPAGATE;

			this.cleanupSettlingGhost();
			this.pressCoords = [x, y];
			this.draggingToggle = toggle;
			this.dragActive = false;
			this.activePressIsTouch = type === Clutter.EventType.TOUCH_BEGIN;
			this.activeTouchSequence = this.activePressIsTouch
				? event.get_event_sequence()
				: null;
			return Clutter.EVENT_PROPAGATE;
		}

		if (this.pressCoords === null) return Clutter.EVENT_PROPAGATE;

		if (type === Clutter.EventType.MOTION) {
			if (this.activePressIsTouch || event.is_pointer_emulated()) {
				return Clutter.EVENT_PROPAGATE;
			}
			return this.handleDragMotion(x, y);
		}

		if (type === Clutter.EventType.BUTTON_RELEASE) {
			if (
				this.activePressIsTouch ||
				event.is_pointer_emulated() ||
				event.get_button() !== Clutter.BUTTON_PRIMARY
			) {
				return Clutter.EVENT_PROPAGATE;
			}
			return this.finishDrag();
		}

		if (
			type === Clutter.EventType.TOUCH_UPDATE ||
			type === Clutter.EventType.TOUCH_END ||
			type === Clutter.EventType.TOUCH_CANCEL
		) {
			if (!this.activePressIsTouch) return Clutter.EVENT_PROPAGATE;
			if (
				this.activeTouchSequence &&
				event.get_event_sequence()?.get_slot() !==
					this.activeTouchSequence.get_slot()
			) {
				return Clutter.EVENT_PROPAGATE;
			}
			if (type === Clutter.EventType.TOUCH_UPDATE) {
				return this.handleDragMotion(x, y);
			}
			return this.finishDrag();
		}

		return Clutter.EVENT_PROPAGATE;
	}

	private beginVisualDrag(startX: number, startY: number): void {
		const source = this.draggingToggle;
		if (!source || !this.badgeOverlay) return;

		this.dragActive = true;
		this.setBadgesVisible(false);

		const [tx, ty] = source.get_transformed_position();
		const [ox, oy] = Global.QuickSettingsMenu.actor.get_transformed_position();
		this.grabOffsetX = startX - tx;
		this.grabOffsetY = startY - ty;

		const ghost = createDragGhost(source);
		this.badgeOverlay.add_child(ghost);
		ghost.set_position(Math.round(tx - ox), Math.round(ty - oy));
		ghost.ease({
			scaleX: GHOST_LIFT_SCALE,
			scaleY: GHOST_LIFT_SCALE,
			duration: GHOST_LIFT_MS,
			mode: Clutter.AnimationMode.EASE_OUT_QUAD,
		});
		this.dragGhost = ghost;
		source.add_style_class_name("QSTWEAKS-edit-drag-placeholder");
	}

	private positionGhost(pointerX: number, pointerY: number): void {
		if (!this.dragGhost) return;
		const [ox, oy] = Global.QuickSettingsMenu.actor.get_transformed_position();
		this.dragGhost.set_position(
			Math.round(pointerX - this.grabOffsetX - ox),
			Math.round(pointerY - this.grabOffsetY - oy),
		);
	}

	private handleDragMotion(x: number, y: number): boolean {
		if (!this.pressCoords || !this.draggingToggle) {
			return Clutter.EVENT_PROPAGATE;
		}
		const [sx, sy] = this.pressCoords;
		if (!this.dragActive) {
			if (Math.hypot(x - sx, y - sy) <= Drag.DragMinPixel) {
				return Clutter.EVENT_PROPAGATE;
			}
			this.beginVisualDrag(sx, sy);
		}

		this.positionGhost(x, y);
		this.updateEdgePaging(x, y);

		const hovered = this.findToggleByAllocation(x, y);
		if (hovered && hovered !== this.draggingToggle) {
			const now = GLib.get_monotonic_time();
			if (now - this.lastSwapTimeUs >= SWAP_COOLDOWN_US) {
				this.lastSwapTimeUs = now;
				this.moveToggleWithFlip(this.draggingToggle, hovered);
			}
		}
		return Clutter.EVENT_STOP;
	}

	private clearEdgePageTimer(): void {
		if (this.edgePageTimeoutId !== null) {
			GLib.source_remove(this.edgePageTimeoutId);
			this.edgePageTimeoutId = null;
		}
		this.edgePageDelta = 0;
	}

	/**
	 * Auto-flips to the previous/next pagination page when dragging near the grid edge.
	 */
	private updateEdgePaging(pointerX: number, pointerY: number): void {
		const pag = this.pagination;
		if (!pag || !pag.isPaginated() || pag.getPageCount() <= 1) {
			this.clearEdgePageTimer();
			return;
		}
		const bounds = pag.getToggleRegionBounds();
		if (!bounds) {
			this.clearEdgePageTimer();
			return;
		}

		const isVertical = pag.getOrientation() === "vertical";
		let delta = 0;
		if (isVertical) {
			if (pointerY <= bounds.y1 + EDGE_TRIGGER_PX) delta = -1;
			else if (pointerY >= bounds.y2 - EDGE_TRIGGER_PX) delta = 1;
		} else {
			if (pointerX <= bounds.x1 + EDGE_TRIGGER_PX) delta = -1;
			else if (pointerX >= bounds.x2 - EDGE_TRIGGER_PX) delta = 1;
		}

		const current = pag.getCurrentPage();
		const count = pag.getPageCount();
		const canMove =
			delta !== 0 &&
			(pag.getWrapAround() ||
				(delta > 0 && current < count - 1) ||
				(delta < 0 && current > 0));
		if (!canMove) {
			this.clearEdgePageTimer();
			return;
		}
		if (this.edgePageDelta === delta && this.edgePageTimeoutId !== null) {
			return;
		}

		this.clearEdgePageTimer();
		this.edgePageDelta = delta;
		this.edgePageTimeoutId = GLib.timeout_add(
			GLib.PRIORITY_DEFAULT,
			EDGE_PAGE_DWELL_MS,
			() => {
				this.edgePageTimeoutId = null;
				const step = this.edgePageDelta;
				this.edgePageDelta = 0;
				if (!this._isEditing || !this.dragActive || !this.draggingToggle) {
					return GLib.SOURCE_REMOVE;
				}
				this.moveDraggedToggleToPage(step);
				return GLib.SOURCE_REMOVE;
			},
		);
	}

	private moveDraggedToggleToPage(delta: number): void {
		const pag = this.pagination;
		const source = this.draggingToggle;
		if (!pag || !source) return;

		const count = pag.getPageCount();
		if (count <= 1) return;
		let targetPage = pag.getCurrentPage() + delta;
		if (pag.getWrapAround()) {
			targetPage = ((targetPage % count) + count) % count;
		} else {
			targetPage = Math.max(0, Math.min(targetPage, count - 1));
		}
		if (targetPage === pag.getCurrentPage()) return;

		const fromIdx = this.activeToggles.indexOf(source);
		if (fromIdx === -1) return;
		const maxPerPage = pag.getMaxPerPage();
		const rawTargetIdx =
			delta > 0
				? targetPage * maxPerPage
				: (targetPage + 1) * maxPerPage - 1;
		const targetIdx = Math.max(
			0,
			Math.min(rawTargetIdx, this.activeToggles.length - 1),
		);

		this.clearFlipConnections();
		this.activeToggles.splice(fromIdx, 1);
		this.activeToggles.splice(targetIdx, 0, source);
		this.syncGridChildOrder();

		this.dirty = true;
		pag.refreshPagination();
		pag.setPage(targetPage);
		Global.QuickSettingsGrid.queue_relayout();
	}

	private syncGridChildOrder(): void {
		const grid = Global.QuickSettingsGrid;
		let last: EditableToggle | null = null;
		for (const toggle of this.activeToggles) {
			if (last) grid.set_child_above_sibling(toggle, last);
			last = toggle;
		}
	}

	private finishDrag(): boolean {
		const wasDrag = this.dragActive;
		const source = this.draggingToggle;
		const ghost = this.dragGhost;

		this.clearEdgePageTimer();
		this.pressCoords = null;
		this.draggingToggle = null;
		this.dragGhost = null;
		this.dragActive = false;
		this.activePressIsTouch = false;
		this.activeTouchSequence = null;

		if (!wasDrag) return Clutter.EVENT_PROPAGATE;

		if (ghost && source) {
			this.settlingGhost = ghost;
			this.settlingSource = source;
			const startSettle = () => {
				if (this.settlingGhost !== ghost) return;
				const [tx, ty] = source.get_transformed_position();
				const [ox, oy] =
					Global.QuickSettingsMenu.actor.get_transformed_position();
				ghost.remove_all_transitions();
				ghost.ease({
					x: Math.round(tx - ox),
					y: Math.round(ty - oy),
					scaleX: 1,
					scaleY: 1,
					duration: GHOST_SETTLE_MS,
					mode: Clutter.AnimationMode.EASE_OUT_QUAD,
					onComplete: () => {
						if (this.settlingGhost !== ghost) return;
						this.cleanupSettlingGhost();
						if (this._isEditing) {
							this.setBadgesVisible(true);
							this.scheduleRepositionBadges();
						}
					},
				});
			};
			// Wait one idle pass so any pending relayout updates `source`'s final coordinates
			GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
				startSettle();
				return GLib.SOURCE_REMOVE;
			});
		} else {
			source?.remove_style_class_name("QSTWEAKS-edit-drag-placeholder");
			if (this._isEditing) {
				this.setBadgesVisible(true);
				this.scheduleRepositionBadges();
			}
		}
		return Clutter.EVENT_STOP;
	}

	private cleanupSettlingGhost(): void {
		if (this.settlingGhost) {
			this.settlingGhost.remove_all_transitions();
			this.settlingGhost.destroy();
			this.settlingGhost = null;
		}
		if (this.settlingSource) {
			this.settlingSource.remove_style_class_name(
				"QSTWEAKS-edit-drag-placeholder",
			);
			this.settlingSource = null;
		}
	}

	private clearDragState(): void {
		this.clearEdgePageTimer();
		if (this.dragGhost) {
			this.dragGhost.remove_all_transitions();
			this.dragGhost.destroy();
			this.dragGhost = null;
		}
		this.draggingToggle?.remove_style_class_name(
			"QSTWEAKS-edit-drag-placeholder",
		);
		this.clearEdgePageTimer();
		this.pressCoords = null;
		this.draggingToggle = null;
		this.dragActive = false;
		this.activePressIsTouch = false;
		this.activeTouchSequence = null;
	}

	private clearFlipConnections(): void {
		for (const [toggle, id] of this.flipConnections) {
			try {
				toggle.disconnect(id);
			} catch {
				// Toggle may already be destroyed
			}
		}
		this.flipConnections.clear();
	}

	/**
	 * Immediately swaps `source` into `target`'s index and animates displaced sibling
	 * tiles from their previous allocation coordinates using a one-shot FLIP transition.
	 */
	private moveToggleWithFlip(
		source: EditableToggle,
		target: EditableToggle,
	): void {
		const fromIdx = this.activeToggles.indexOf(source);
		const toIdx = this.activeToggles.indexOf(target);
		if (fromIdx === -1 || toIdx === -1) return;

		this.clearFlipConnections();
		const visibleSet = this.pagination?.isPaginated()
			? new Set(this.pagination.getActivePageToggles())
			: null;
		const oldPositions = new Map<EditableToggle, [number, number]>();
		for (const toggle of this.activeToggles) {
			if (toggle === source || (visibleSet && !visibleSet.has(toggle))) {
				continue;
			}
			const alloc = toggle.get_allocation_box();
			oldPositions.set(toggle, [
				alloc.x1 + toggle.translation_x,
				alloc.y1 + toggle.translation_y,
			]);
		}

		this.activeToggles.splice(fromIdx, 1);
		this.activeToggles.splice(toIdx, 0, source);
		this.syncGridChildOrder();

		for (const [toggle, [oldX, oldY]] of oldPositions) {
			const id = toggle.connect("notify::allocation", () => {
				const currentId = this.flipConnections.get(toggle);
				if (currentId !== undefined) {
					this.flipConnections.delete(toggle);
					toggle.disconnect(currentId);
				}
				const newAlloc = toggle.get_allocation_box();
				const dx = oldX - newAlloc.x1;
				const dy = oldY - newAlloc.y1;
				if (Math.hypot(dx, dy) <= 1) return;
				toggle.remove_all_transitions();
				toggle.translation_x = dx;
				toggle.translation_y = dy;
				toggle.ease({
					translationX: 0,
					translationY: 0,
					duration: FLIP_DURATION_MS,
					mode: Clutter.AnimationMode.EASE_OUT_QUAD,
				});
			});
			this.flipConnections.set(toggle, id);
		}

		this.dirty = true;
		this.pagination?.refreshPagination();
		Global.QuickSettingsGrid.queue_relayout();
	}

	private persistChanges(
		activeToggles: EditableToggle[],
		hiddenEntries: HiddenEntry[],
	): void {
		const existingOrder = this.getOrder();
		const usedRules = new Set<ToggleOrderItem>();
		const newOrder: ToggleOrderItem[] = [];

		for (const toggle of activeToggles) {
			const existing = existingOrder.find(
				(item) => !item.nonOrdered && ToggleOrderItem.toggleMatch(item, toggle),
			);
			if (existing) {
				usedRules.add(existing);
				newOrder.push({ ...existing, hide: false });
			} else {
				newOrder.push(createRuleForToggle(toggle, false));
			}
		}

		newOrder.push({ nonOrdered: true, hide: false });

		for (const entry of hiddenEntries) {
			const existing = existingOrder.find(
				(item) =>
					!item.nonOrdered &&
					!usedRules.has(item) &&
					item.constructorName === entry.rule.constructorName &&
					item.gtypeName === entry.rule.gtypeName &&
					item.titleRegex === entry.rule.titleRegex,
			);
			if (existing) usedRules.add(existing);
			newOrder.push({ ...entry.rule, hide: true });
		}

		for (const item of existingOrder) {
			if (item.nonOrdered || usedRules.has(item)) continue;
			newOrder.push({ ...item });
		}

		Global.Settings.set_value(
			"toggles-layout-order",
			serializeToggleOrder(newOrder),
		);
		if (!Global.Settings.get_boolean("toggles-layout-enabled")) {
			Global.Settings.set_boolean("toggles-layout-enabled", true);
		}
	}
}
