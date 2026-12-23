import "./styles.css";
import { applicationUpdateBridge } from "./application-update-bridge";
import { ApplicationUpdateController, BrowserApplicationUpdateView } from "./application-update";
import { bridge } from "./bridge";
import { subscribeOpenLocation } from "./native-menu";
import { createTauriPackageManagementBridge, packageBridge } from "./package-bridge";
import { browserFrameDom, browserThemeSource, PackageMountController } from "./package-mount";
import { createPackageShell } from "./package-shell";
import { createInstallationPackageVisibility } from "./package-visibility";
import { Shell, shellFrameFromDocument } from "./shell";
import { createInstallationThemeController } from "./theme";
import { ShellController } from "./view";

const theme = createInstallationThemeController();
const frame = shellFrameFromDocument();
const packageShell = createPackageShell(
  packageBridge,
  new PackageMountController(
    packageBridge,
    browserFrameDom,
    browserThemeSource({
      root: document.documentElement,
      getComputedStyle: (element) => getComputedStyle(element),
      matchMedia: (query) => window.matchMedia(query),
      preferences: theme,
    }),
    undefined,
    undefined,
    {
      available: (origin) => shell.canOpenPackageSettings(origin),
      open: (origin) => shell.openPackageSettings(origin),
    },
    {
      opened: (origin) => { shell.packageLinkOpened(origin); },
      current: (origin, resource) => { shell.reportCurrentResource(origin, resource); },
      cancelFollow: (origin) => { shell.cancelPackageFollow(origin); },
      follow: (origin, href) => shell.followPackageLink(origin, href),
      copy: (origin, resource) => shell.copyPackageLink(origin, resource),
      outcome: (origin, outcome) => { shell.packageLinkOutcome(origin, outcome); },
    },
  ),
  frame.packageMount,
);

const updateView = new BrowserApplicationUpdateView(
  document.getElementById("application-update-notice")!,
  document.getElementById("application-update-terminal")!,
  (blocked) => { shell.setApplicationUpdating(blocked); document.getElementById("app")!.hidden = blocked; },
);
const shell = new Shell(frame, {
  packageShell,
  // The update control sits right of the gear in the toolbar; only its mount host moved (R07).
  mountApplicationUpdates: (root) => { updateView.mountFooter(root); },
  packageManagement: createTauriPackageManagementBridge(),
  theme,
  packageVisibility: createInstallationPackageVisibility(),
  workspaceActions: {
    selectWorkspace: (workspaceId) => { controller.selectWorkspace(workspaceId); },
    createWorkspace: async (name, personName) => { await controller.createWorkspace(name, personName); },
    joinWorkspace: async (invitation, personName) => { await controller.joinWorkspace(invitation, personName); },
    rename: async (workspaceId, name) => { await controller.rename(workspaceId, name); },
    renameWorkspace: async (workspaceId, name) => { await controller.renameWorkspace(workspaceId, name); },
    deleteWorkspace: async (workspaceId) => { await controller.deleteWorkspace(workspaceId); },
    addAgent: async (workspaceId, name) => { await controller.addAgent(workspaceId, name); },
    removeAgent: async (workspaceId, agentId) => { await controller.removeAgent(workspaceId, agentId); },
    removePerson: (workspaceId, personId) => controller.removePerson(workspaceId, personId),
    removeDevice: (workspaceId, deviceIdentity) => controller.removeDevice(workspaceId, deviceIdentity),
    renameAgent: async (workspaceId, agentId, name) => { await controller.renameAgent(workspaceId, agentId, name); },
    copyInvitation: (workspaceId) => controller.copyInvitation(workspaceId),
    copyDevicePairingInvitation: (workspaceId) => controller.copyDevicePairingInvitation(workspaceId),
    claimDevicePairing: (invitation) => controller.claimDevicePairing(invitation),
    completeDevicePairing: (invitation) => controller.completeDevicePairing(invitation),
    refreshDevicePairings: (workspaceId) => controller.refreshDevicePairings(workspaceId),
    decideDevicePairing: (workspaceId, id, label) => controller.decideDevicePairing(workspaceId, id, label),
    refreshMembership: async (workspaceId) => { await controller.refreshMembership(workspaceId); },
    retry: async () => { await controller.load(); },
    dismissError: () => { controller.dismissError(); },
    dismissMembershipRefreshWarning: () => { controller.dismissMembershipRefreshWarning(); },
  },
});

const controller = new ShellController(bridge, (model) => {
  shell.updateWorkspace(model);
});

void packageShell.startSnapshotUpdates({
  update: (snapshot) => { shell.updatePackages(snapshot); },
  fail: () => { shell.updatePackageSnapshotFailure(); },
}).catch(() => undefined);
void controller.load();
window.addEventListener("beforeunload", () => { controller.dispose(); shell.dispose(); }, { once: true });

// The macOS Go menu (⌘L, ⌘K) reaches the Shell even while a Package frame has focus.
const stopOpenLocation = subscribeOpenLocation(() => { shell.focusAddressFromMenu(); }).catch(() => () => undefined);
window.addEventListener("beforeunload", () => { void stopOpenLocation.then((stop) => { stop(); }); }, { once: true });

const updates = new ApplicationUpdateController(applicationUpdateBridge, (view) => { updateView.render(view, updates); });
void updates.attach();
window.addEventListener("pageshow", () => { void updates.attach(); });
window.addEventListener("beforeunload", () => { updates.detach(); updateView.dispose(); }, { once: true });
