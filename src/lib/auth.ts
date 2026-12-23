import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";
import { getPool } from "@/lib/db";
import { verifyPassword } from "@/lib/password";

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z
    .string()
    .min(1)
    .refine((val) => Buffer.byteLength(val, "utf8") <= 72),
});

interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  is_eval: boolean;
}

const configuredUrl = process.env.AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "";
const useSecureCookies =
  configuredUrl.startsWith("https://") || process.env.VERCEL === "1";

export const { handlers, auth, signIn, signOut } = NextAuth({
  session: { strategy: "jwt" },
  useSecureCookies,
  trustHost: true,
  pages: {
    signIn: "/login",
  },
  cookies: {
    sessionToken: {
      name: useSecureCookies
        ? "__Secure-authjs.session-token"
        : "authjs.session-token",
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: useSecureCookies,
      },
    },
  },
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(rawCredentials) {
        const parsed = credentialsSchema.safeParse(rawCredentials);
        if (!parsed.success) {
          return null;
        }

        const { email, password } = parsed.data;
        const pool = getPool();
        const result = await pool.query<UserRow>(
          `SELECT id, email, password_hash, is_eval
           FROM users
           WHERE email = $1
           LIMIT 1`,
          [email]
        );

        const user = result.rows[0];
        if (!user || user.is_eval || !user.password_hash) {
          return null;
        }

        const valid = await verifyPassword(password, user.password_hash);
        if (!valid) {
          return null;
        }

        return {
          id: user.id,
          email: user.email,
        };
      },
    }),
  ],
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.sub = user.id;
        token.email = user.email;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user && typeof token.sub === "string") {
        session.user.id = token.sub;
      }
      if (session.user && typeof token.email === "string") {
        session.user.email = token.email;
      }
      return session;
    },
  },
});
