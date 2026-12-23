"use client";

import { useState } from "react";
import { signOut } from "next-auth/react";

export function LogoutButton() {
  const [loading, setLoading] = useState(false);

  async function handleLogout() {
    setLoading(true);
    await signOut({ redirectTo: "/login" });
  }

  return (
    <button type="button" onClick={handleLogout} disabled={loading}>
      {loading ? "Logging out..." : "Log out"}
    </button>
  );
}
