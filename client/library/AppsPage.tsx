import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { matchesQuery } from "../../shared/library";
import { appsRemoveKeyRpc, appsLoginRpc, appsCancelLoginRpc } from "../../shared/rpc";
import { Button, CardNote, RowText, SearchField, SectionMeta, StatusBadge } from "../panel/controls";
import { useAppsAccounts, useAppsCatalog, useAppsInvalidate, useAppsStatus } from "./apps";
import { AppLogo, DangerZone, PageTitle } from "./parts";
import { errorText } from "../native";
import { translate, useI18n, useT } from "../i18n";

type Colors = PluginTheme["colors"];

/** Rows rendered at once; the catalog runs past a thousand apps, so search narrows it. */
const SHOWN = 50;

interface AppsPageProps {
  colors: Colors;
  showTitle: boolean;
  /** App whose sign-in is open in the browser. */
  pending: string | null;
  onConnect(slug: string): void;
}

/** Composio setup, then the app catalog with a Connect button per app. */
export function AppsPage({ colors, showTitle, pending, onConnect }: AppsPageProps) {
  const tr = useT();
  const status = useAppsStatus();
  const configured = status.data?.configured ?? false;
  const invalidate = useAppsInvalidate();
  const email = status.data?.account?.email;
  const organization = status.data?.account?.organization;
  useEffect(() => {
    if (configured) void invalidate();
  }, [configured, email, organization]);
  return (
    <>
      {showTitle ? <PageTitle colors={colors} title={tr("Connected apps")} /> : null}
      {status.isError ? <SettingsRow label={tr("Couldn't load Composio status")} error={errorText(status.error)} /> : null}
      {status.isLoading ? <CardNote colors={colors} loading text={tr("Loading...")} /> : configured ? <Catalog colors={colors} pending={pending} onConnect={onConnect} accountLabel={status.data?.account ? `${status.data.account.email} · ${status.data.account.organization}` : null} /> : <Setup colors={colors} />}
    </>
  );
}

function Setup({ colors, legacy = false }: { colors: Colors; legacy?: boolean }) {
  const tr = useT();
  const { locale } = useI18n();
  const startLogin = useRpc(appsLoginRpc);
  const cancelLogin = useRpc(appsCancelLoginRpc);
  const status = useAppsStatus();
  const invalidate = useAppsInvalidate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const login = status.data?.login;
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await startLogin({});
      await invalidate();
      await openExternalUrl(next.url);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    setBusy(true);
    setError(null);
    try {
      await cancelLogin({});
      await invalidate();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsSection
      title={tr("Composio")}
      info={legacy
        ? tr("This host uses a saved project key. Sign in to switch to your personal Composio account and its apps. Existing project connections stay in their original project.")
        : tr("Sign in to your Composio account in your browser, then choose which apps your bots can use. Your credentials stay on this host.")}
    >
      <SettingsCard>
        {login ? (
          <>
            <SettingsRow label={tr("Waiting for Composio approval")} hint={translate(locale, "Check that the browser shows code {{code}}. Sign-in expires at {{time}}.", { code: login.code, time: new Date(login.expiresAt).toLocaleTimeString() })} />
            <SettingsAction label={tr("Continue sign-in")} actionLabel={tr("Open browser")} onPress={() => void openExternalUrl(login.url).catch((caught) => setError(errorText(caught)))} />
            <SettingsAction label={tr("Cancel sign-in")} actionLabel={tr("Cancel")} disabled={busy} onPress={() => void cancel()} />
          </>
        ) : (
          <SettingsAction label={tr("Sign in to Composio")} hint={tr("Approve access in your browser")} actionLabel={busy ? tr("Opening...") : tr("Sign in")} disabled={busy} onPress={() => void start()} />
        )}
        {error || status.data?.loginError ? <SettingsRow label={tr("Couldn't sign in")} error={error ?? status.data?.loginError ?? undefined} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function Catalog({ colors, pending, onConnect, accountLabel }: { colors: Colors; pending: string | null; onConnect(slug: string): void; accountLabel: string | null }) {
  const tr = useT();
  const catalog = useAppsCatalog(true);
  const accounts = useAppsAccounts(true, pending !== null);
  const removeKey = useRpc(appsRemoveKeyRpc);
  const invalidate = useAppsInvalidate();
  const [query, setQuery] = useState("");
  const apps = catalog.data?.apps ?? [];
  const connected = new Set((accounts.data?.accounts ?? []).filter((account) => account.status === "connected").map((account) => account.slug));
  const matches = apps.filter((app) => matchesQuery(query, app.name, app.slug, app.description));
  const shown = matches.slice(0, SHOWN);

  return (
    <>
      {!accountLabel ? <Setup colors={colors} legacy /> : null}
      <View style={{ marginBottom: 12 }}>
        <SearchField colors={colors} value={query} onChangeText={setQuery} placeholder={tr("Search apps")} />
      </View>
      <SettingsSection title={tr("Apps")} trailing={apps.length ? <SectionMeta colors={colors} text={tr("{{count}} apps", { count: apps.length.toLocaleString() })} /> : undefined}>
        <SettingsCard>
          {catalog.isLoading ? <CardNote colors={colors} loading text={tr("Loading apps...")} /> : null}
          {catalog.isError ? <SettingsRow label={tr("Couldn't load the apps")} error={catalog.error instanceof Error ? catalog.error.message : String(catalog.error)} /> : null}
          {!catalog.isLoading && !catalog.isError && matches.length === 0 ? <CardNote colors={colors} text={query.trim() ? tr('No apps match "{{query}}"', { query: query.trim() }) : tr("No apps")} /> : null}
          {shown.map((app) => (
            <View key={app.slug} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 16, minHeight: 56 }}>
              <AppLogo colors={colors} app={app} />
              <RowText colors={colors} label={app.name} hint={app.description || null} hintLines={1} />
              {connected.has(app.slug) ? (
                <StatusBadge colors={colors} label={tr("Connected")} variant="success" />
              ) : (
                <Button colors={colors} variant="outline" label={pending === app.slug ? tr("Waiting...") : tr("Connect")} loading={pending === app.slug} disabled={pending !== null && pending !== app.slug} onPress={() => onConnect(app.slug)} />
              )}
            </View>
          ))}
          {matches.length > SHOWN ? <CardNote colors={colors} text={tr("Showing {{shown}} of {{total}}. Search to find more.", { shown: SHOWN, total: matches.length.toLocaleString() })} /> : null}
        </SettingsCard>
      </SettingsSection>
      <DangerZone
        label={tr("Composio account")}
        hint={accountLabel ?? tr("Connected with a saved project key")}
        actionLabel={tr("Sign out")}
        confirmTitle={tr("Sign out of Composio?")}
        confirmMessage={tr("Bots lose access to connected apps on this host until you sign in again. Your app connections stay in Composio.")}
        onConfirm={() => void removeKey({}).then(invalidate)}
      />
    </>
  );
}
