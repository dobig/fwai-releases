import { fwaiSignInAgainNotice } from "@t3tools/client-runtime/fwai-gateway";
import {
  CircleAlertIcon,
  LogInIcon,
  LogOutIcon,
  ServerIcon,
  SmartphoneIcon,
  UserRoundIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { T } from "gt-react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { FwaiSignOutConfirm } from "../../fwai/chat/FwaiSignOutConfirm";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { type AccountPageId, AccountPagesDialog } from "./AccountPagesDialog";

export function AccountSidebarMenu() {
  if (!hasCloudPublicConfig()) return null;
  return <SignedInAccountSidebarMenu />;
}

function SignedInAccountSidebarMenu() {
  const state = useFwaiAccount();
  const [page, setPage] = useState<AccountPageId | null>(null);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const signInAgain = useSyncExternalStore(
    fwaiSignInAgainNotice.subscribe,
    fwaiSignInAgainNotice.get,
  );
  if (state.status !== "signedIn") return null;
  const signOut = async () => {
    fwaiSignInAgainNotice.clear();
    await getFwaiAccountSession()?.signOut();
  };

  return (
    <>
      <SidebarMenu>
        <SidebarMenuItem>
          <Menu>
            <MenuTrigger render={<SidebarMenuButton />}>
              <UserRoundIcon />
              <span>{state.user.username}</span>
              {signInAgain ? <CircleAlertIcon className="ml-auto text-warning" /> : null}
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              {state.user.email ? (
                <div className="px-2 py-1 text-xs text-muted-foreground">{state.user.email}</div>
              ) : null}
              <MenuItem onClick={() => setPage("mobile-clients")}>
                <SmartphoneIcon />
                <T>Mobile clients</T>
              </MenuItem>
              <MenuItem onClick={() => setPage("t3-connect")}>
                <ServerIcon />
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
                fwai Connect
              </MenuItem>
              <MenuSeparator />
              {signInAgain ? (
                <>
                  <div className="max-w-64 px-2 py-1 text-xs text-muted-foreground">
                    <T>Sign in again so fwai can recognize this app.</T>
                  </div>
                  <MenuItem onClick={() => void signOut()}>
                    <LogInIcon />
                    <T>Sign in again</T>
                  </MenuItem>
                </>
              ) : null}
              <MenuItem onClick={() => setConfirmSignOut(true)}>
                <LogOutIcon />
                <T>Sign out</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>
      <AccountPagesDialog page={page} onPageChange={setPage} onClose={() => setPage(null)} />
      {confirmSignOut ? (
        <FwaiSignOutConfirm signOut={signOut} onClose={() => setConfirmSignOut(false)} />
      ) : null}
    </>
  );
}
