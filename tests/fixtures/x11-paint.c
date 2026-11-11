/*
 * Test fixture for tests/desktop-x11-feed.test.ts: paints solid-colour windows on an X display and stays until killed.
 *   x11-paint X Y W H RRGGBB [X Y W H RRGGBB ...]
 * Override-redirect windows, so no window manager is needed. Built by the test with: cc -o x11-paint x11-paint.c -lX11
 */
#include <X11/Xlib.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
  Display *d = XOpenDisplay(NULL);
  if (!d) {
    fprintf(stderr, "cannot open the display\n");
    return 1;
  }
  int s = DefaultScreen(d);
  for (int i = 1; i + 4 < argc; i += 5) {
    XSetWindowAttributes a;
    a.override_redirect = True;
    a.background_pixel = strtoul(argv[i + 4], NULL, 16);
    Window w = XCreateWindow(d, RootWindow(d, s), atoi(argv[i]), atoi(argv[i + 1]), atoi(argv[i + 2]), atoi(argv[i + 3]), 0,
                             CopyFromParent, InputOutput, CopyFromParent, CWOverrideRedirect | CWBackPixel, &a);
    XMapRaised(d, w);
  }
  XSync(d, False);
  printf("painted\n");
  fflush(stdout);
  for (;;) pause();
}
