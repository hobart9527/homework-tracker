import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";

const intlMiddleware = createMiddleware(routing);

export function normalizeProtectedPath(pathname: string) {
  for (const locale of routing.locales) {
    if (pathname === `/${locale}`) {
      return "/";
    }

    if (pathname.startsWith(`/${locale}/`)) {
      return pathname.slice(locale.length + 1) || "/";
    }
  }

  return pathname;
}

export function isParentProtectedPath(pathname: string) {
  const normalizedPath = normalizeProtectedPath(pathname);
  const protectedPaths = ["/dashboard", "/homework", "/children", "/settings"];

  return protectedPaths.some((path) => normalizedPath.startsWith(path));
}

export function isChildProtectedPath(pathname: string) {
  const normalizedPath = normalizeProtectedPath(pathname);
  const childProtectedPaths = ["/progress", "/rewards", "/prep"];

  return (
    normalizedPath === "/" ||
    childProtectedPaths.some((path) => normalizedPath.startsWith(path))
  );
}

export async function middleware(request: NextRequest) {
  // Run next-intl middleware first
  const intlResponse = intlMiddleware(request);

  // Create supabase client that can modify cookies on intlResponse
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        get(name: string) {
          return request.cookies.get(name)?.value;
        },
        set(name: string, value: string, options: CookieOptions) {
          request.cookies.set({
            name,
            value,
            ...options,
          });
          intlResponse.cookies.set({
            name,
            value,
            ...options,
          });
        },
        remove(name: string, options: CookieOptions) {
          request.cookies.set({
            name,
            value: "",
            ...options,
          });
          intlResponse.cookies.set({
            name,
            value: "",
            ...options,
          });
        },
      },
    }
  );

  const {
    data: { session },
  } = await supabase.auth.getSession();
  const user = session?.user ?? null;

  const isProtectedPath = isParentProtectedPath(request.nextUrl.pathname);
  const isProtectedChildPath = isChildProtectedPath(request.nextUrl.pathname);

  if (isProtectedPath && !user) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  // Child routes need auth too (redirect to child-login)
  if (isProtectedChildPath && !user) {
    const url = request.nextUrl.clone();
    url.pathname = "/child-login";
    return NextResponse.redirect(url);
  }

  // If intl middleware redirected, attach auth cookies to the redirect
  if (intlResponse.status !== 200) {
    const redirectResponse = NextResponse.redirect(
      intlResponse.headers.get("location") || "/",
      intlResponse.status
    );
    intlResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie.name, cookie.value);
    });
    return redirectResponse;
  }

  return intlResponse;
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|robots.txt|sitemap.*|manifest.*|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|json|txt|xml|css|js|woff|woff2|ttf|otf)$).*)",
  ],
};
