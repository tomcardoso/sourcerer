/// <reference types="vite/client" />

import type {
  ThemeMode,
  Project,
  User,
  ContactListItem,
  ContactDetail,
  CreateContactInput,
  UpdateContactInput,
  AddContactDetailInput,
  AddContactDetailResult,
  UpdateContactNotesInput,
  UpdateSharedNotesInput,
  SharedTagInput,
  UpdateMembershipInput,
  ProjectContactRow,
  InteractionLogEntry,
  ContactLogEntry,
  ScratchpadDraft,
  StatusOption,
  PriorityOption,
  CreateSharedProjectResult,
  JoinSharedProjectResult,
  SyncStatusEvent,
  DecodePayloadResult,
  ContactAlertRss,
  ContactAlertMention,
  Reminder,
  ImportResult,
  DuplicatePair,
  ContactScreenshot,
  SearchResult,
  TimelineEntry,
  UnlockResult,
  DiagnosticsReport,
  SaveDiagnosticsResult,
} from '@shared/types';

declare global {
  interface Window {
    sourcerer: {
      // Auth
      checkFirstLaunch: () => Promise<{ isFirstLaunch: boolean }>;
      completeSetup: (data: {
        firstName: string;
        lastName: string;
        email: string;
        password: string;
      }) => Promise<{ success: boolean; error?: string }>;
      useDefaultVault: () => Promise<{ error: string } | null>;
      pickVaultLocation: () => Promise<{ path?: string; error?: string } | null>;
      openExistingVault: () => Promise<{ success: boolean; error?: string } | null>;
      unlock: (password: string) => Promise<UnlockResult>;
      buildDiagnosticsReport: () => Promise<DiagnosticsReport>;
      saveDiagnosticsReport: () => Promise<SaveDiagnosticsResult>;
      takePendingDiagnostics: () => Promise<boolean>;
      onOpenDiagnostics: (callback: () => void) => () => void;
      lock: () => Promise<void>;
      expandForSetup: () => Promise<void>;
      onLocked: (callback: () => void) => () => void;
      onExtensionAccessRequest: (callback: () => void) => () => void;
      approveExtension: () => Promise<void>;
      denyExtension: () => Promise<void>;

      // App data
      getUser: () => Promise<User>;

      // Projects
      listProjects: () => Promise<Project[]>;
      createProject: (data: { name: string; description?: string }) => Promise<Project>;
      createSharedProject: (data: {
        name: string;
        description?: string;
      }) => Promise<CreateSharedProjectResult | null>;
      joinSharedProject: (data: {
        encodedPayload: string;
        localPath: string;
      }) => Promise<JoinSharedProjectResult | null>;
      getSetupPayload: (projectId: string) => Promise<string | null>;
      relocateSharedProject: (projectId: string, newPath: string) => Promise<void>;
      convertProjectToShared: (projectId: string) => Promise<{ project: Project; payload: string } | null>;
      regenerateSharedProject: (projectId: string) => Promise<{ payload: string } | null>;
      rotateSharedKey: (projectId: string) => Promise<{ payload: string } | null>;
      renameProject: (id: string, name: string) => Promise<void>;
      updateProject: (id: string, name: string, description: string | null) => Promise<Project>;
      archiveProject: (id: string) => Promise<void>;
      unarchiveProject: (id: string) => Promise<void>;
      deleteProject: (id: string) => Promise<void>;
      unshareProject: (id: string) => Promise<Project>;

      // Contacts
      listContacts: () => Promise<ContactListItem[]>;
      getContact: (id: string) => Promise<ContactDetail>;
      createContact: (data: CreateContactInput) => Promise<ContactListItem>;
      updateContact: (data: UpdateContactInput) => Promise<void>;
      updateContactNotes: (data: UpdateContactNotesInput) => Promise<void>;
      addContactDetail: (data: AddContactDetailInput) => Promise<AddContactDetailResult>;
      deleteContact: (id: string) => Promise<void>;
      listContactsForProject: (projectId: string) => Promise<ProjectContactRow[]>;
      checkCollision: (data: {
        emails: string[];
        phones: string[];
        excludeId?: string;
      }) => Promise<{ email: Record<string, string>; phone: Record<string, string> }>;

      // Memberships
      addToProject: (contactId: string, projectId: string) => Promise<void>;
      removeFromProject: (contactId: string, projectId: string) => Promise<void>;
      updateMembership: (data: UpdateMembershipInput) => Promise<void>;
      bulkUpdateMemberships: (data: { membershipIds: string[]; status?: string | null; priority?: string | null }) => Promise<void>;
      setMembershipReporters: (membershipId: string, reporters: Array<{ email: string; name: string }>) => Promise<void>;
      listProjectReporters: (projectId: string) => Promise<Array<{ email: string; name: string }>>;
      listProjectTimeline: (projectId: string) => Promise<TimelineEntry[]>;
      listAllTimeline: () => Promise<TimelineEntry[]>;

      // Interaction log
      listInteractionLog: (membershipId: string) => Promise<InteractionLogEntry[]>;
      addInteractionLogEntry: (membershipId: string, body: string, createdAt?: number, extraMembershipIds?: string[]) => Promise<InteractionLogEntry>;
      listContactLog: (contactId: string) => Promise<ContactLogEntry[]>;
      updateInteractionLogEntry: (id: string, body: string, createdAt?: number) => Promise<InteractionLogEntry>;
      deleteInteractionLogEntry: (interactionId: string) => Promise<void>;
      addGlobalLogEntry: (contactId: string, body: string, createdAt?: number, membershipIds?: string[]) => Promise<ContactLogEntry>;
      setContactDefaultProject: (contactId: string, membershipId: string | null) => Promise<void>;
      getContactCount: () => Promise<number>;
      getContactInteractionCount: (contactId: string) => Promise<number>;
      validatePhone: (raw: string) => Promise<boolean>;
      addContactTag: (contactId: string, tag: string) => Promise<void>;
      removeContactTag: (contactId: string, tag: string) => Promise<void>;
      updateSharedNotes: (data: UpdateSharedNotesInput) => Promise<void>;
      addSharedTag: (data: SharedTagInput) => Promise<void>;
      removeSharedTag: (data: SharedTagInput) => Promise<void>;
      listAllContactTags: () => Promise<string[]>;

      // Scratchpad
      listScratchpad: (contactId: string, projectId: string) => Promise<ScratchpadDraft[]>;
      saveScratchpad: (data: {
        id?: string;
        contactId: string;
        projectId: string;
        label: string;
        body: string;
      }) => Promise<ScratchpadDraft>;
      deleteScratchpad: (id: string) => Promise<void>;

      // Options
      listStatusOptions: () => Promise<StatusOption[]>;
      listPriorityOptions: () => Promise<PriorityOption[]>;

      // Settings
      updateUser: (data: { firstName: string; lastName: string; email: string }) => Promise<User>;
      setPhoneCountry: (country: string) => Promise<User>;
      setStalenessEnabled: (enabled: boolean) => Promise<User>;
      setStalenessThreshold: (days: number) => Promise<User>;
      setOutreachRemindersEnabled: (enabled: boolean) => Promise<User>;
      setOutreachRequireInteraction: (required: boolean) => Promise<User>;
      changePassword: (currentPassword: string, newPassword: string) => Promise<{ success: boolean; error?: string }>;
      setAlertNotificationsEnabled: (enabled: boolean) => Promise<User>;
      setReminderNotificationsEnabled: (enabled: boolean) => Promise<User>;
      setRssPollInterval: (hours: number) => Promise<User>;
      setWaybackEnabled: (enabled: boolean) => Promise<User>;
      setArchiveKeys: (accessKey: string, secretKey: string) => Promise<User>;
      setPriorityInterval: (id: string, days: number | null) => Promise<void>;
      getCalendarUrl: () => Promise<string>;
      regenerateCalendarToken: () => Promise<User>;
      getIdleTimeout: () => Promise<number>;
      setIdleTimeout: (seconds: number) => Promise<void>;
      getTheme: () => Promise<ThemeMode>;
      setTheme: (mode: ThemeMode) => Promise<User>;

      // Export
      exportProject: (projectId: string, mode: 'full' | 'sanitized', contactIds?: string[], format?: 'sourcerer' | 'gmail' | 'outlook') => Promise<{ success: boolean; error?: string }>;

      // Sync
      triggerSync: (projectId: string) => Promise<SyncStatusEvent>;
      pollAll: () => Promise<void>;
      openFileDialog: (options?: { defaultPath?: string }) => Promise<string | null>;
      decodePayload: (encoded: string) => Promise<DecodePayloadResult>;
      onSyncStatus: (callback: (event: SyncStatusEvent) => void) => () => void;

      // Alerts / RSS mentions
      listAlertRss: (contactId: string) => Promise<ContactAlertRss[]>;
      addAlertRss: (contactId: string, rssUrl: string) => Promise<void>;
      removeAlertRss: (id: string) => Promise<void>;
      clearAlertRss: (contactId: string) => Promise<void>;
      listMentions: () => Promise<ContactAlertMention[]>;
      markMentionSeen: (id: string) => Promise<void>;
      markAllMentionsSeen: () => Promise<void>;
      dismissMention: (id: string) => Promise<void>;
      clearAllMentions: () => Promise<void>;
      getUnseenMentionCount: () => Promise<number>;
      pollAlertsNow: () => Promise<void>;
      getFeedCount: () => Promise<number>;
      getLastFetched: () => Promise<number | null>;
      onMentionsUpdated: (callback: () => void) => () => void;

      // Reminders
      listRemindersForContactProject: (contactId: string, projectId: string) => Promise<Reminder[]>;
      listRemindersForContact: (contactId: string) => Promise<Reminder[]>;
      listAllReminders: () => Promise<Reminder[]>;
      createReminder: (data: {
        contactId: string;
        projectId?: string;
        dueDate: number;
        note?: string;
      }) => Promise<Reminder>;
      completeReminder: (id: string) => Promise<void>;
      uncompleteReminder: (id: string) => Promise<void>;
      deleteReminder: (id: string) => Promise<void>;
      updateReminder: (data: { id: string; dueDate: number; note: string | null }) => Promise<Reminder>;

      // vCard export
      exportVCardContact: (contactId: string) => Promise<void>;
      exportVCardProject: (projectId: string, contactIds?: string[]) => Promise<void>;
      exportVCardAllContacts: (contactIds?: string[]) => Promise<void>;
      exportAllContacts: (contactIds?: string[], format?: 'sourcerer' | 'gmail' | 'outlook') => Promise<{ success: boolean; error?: string }>;

      // CSV / vCard import
      importCsv: (data: { projectId?: string }) => Promise<ImportResult>;
      importVcf: (data: { projectId?: string }) => Promise<ImportResult>;
      downloadSampleCsv: () => Promise<void>;

      // Backup
      exportBackup: (password: string) => Promise<{ success: boolean; error?: string }>;
      restoreBackup: (password: string) => Promise<{ success: boolean; canceled?: boolean; error?: string }>;
      runAutoBackup: () => Promise<{ success: boolean; error?: string }>;
      getAutoBackupSettings: () => Promise<{ enabled: boolean; destPath: string | null; maxCount: number }>;
      setAutoBackupSettings: (data: { enabled?: boolean; destPath?: string | null; maxCount?: number }) => Promise<void>;
      chooseBackupFolder: () => Promise<string | null>;
      getVaultPath: () => Promise<string>;
      revealVault: () => Promise<void>;
      moveVault: () => Promise<{ success: boolean; error?: string; newPath?: string }>;

      // Search
      searchGlobal: (query: string) => Promise<SearchResult[]>;

      onRemindersChanged: (callback: () => void) => () => void;
      onContactsChanged: (callback: () => void) => () => void;

      // Screenshots
      onScreenshotReceived: (callback: (tempId: string) => void) => () => void;
      assignScreenshot: (data: { tempId: string; contactId: string }) => Promise<{ success: boolean; error?: string }>;
      listScreenshots: (contactId: string) => Promise<ContactScreenshot[]>;
      loadScreenshot: (screenshotId: string) => Promise<{ data: string } | { error: string }>;
      deleteScreenshot: (screenshotId: string) => Promise<void>;
      saveScreenshot: (screenshotId: string) => Promise<{ success: boolean; error?: string }>;
      getScreenshotFolderSize: () => Promise<number>;
      openScreenshotFolder: () => Promise<void>;
      onScreenshotAssigned: (callback: (contactId: string) => void) => () => void;

      // Panic wipe
      panicWipe: () => Promise<void>;

      // Dedup
      getDuplicatePairs: () => Promise<DuplicatePair[]>;
      mergeContacts: (data: {
        winnerId: string;
        loserId: string;
        strategy: 'keep' | 'merge' | 'skip';
      }) => Promise<void>;
      onDuplicatePairsUpdated: (callback: (count: number) => void) => () => void;
      onWaybackUpdated: (callback: (contactId: string) => void) => () => void;
      onWaybackStatus: (callback: (payload: { contactId: string; url: string; status: 'pending' | 'failed' }) => void) => () => void;

      // Updater
      onUpdateAvailable: (callback: (info: { version: string }) => void) => () => void;
      onUpdateDownloaded: (callback: (info: { version: string }) => void) => () => void;
      onUpdateDownloadProgress: (callback: (info: { percent: number }) => void) => () => void;
      onUpdateError: (callback: (info: { message: string }) => void) => () => void;
      downloadUpdate: () => Promise<void>;
      quitAndInstall: () => Promise<void>;
      simulateUpdate?: () => Promise<void>;
      getUpdateState: () => Promise<{ event: 'available' | 'downloading' | 'downloaded'; version: string; percent?: number } | null>;
      showUpdateError: () => Promise<void>;
      appVersion: string;
    };
  }
}
