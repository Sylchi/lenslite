/**
 * Source-backed Linux surface backend.
 *
 * The target-side surface ABI is one small C header. On Linux x86-64 the
 * implementation compiles into the image as ordinary C and talks the Wayland
 * wire protocol directly over `AF_UNIX` (`wl_shm` + `xdg-shell`), with no
 * libwayland, no X11 and no external process. This module owns only the source
 * text; `lib/lang/cppinclude.js` exposes it as the built-in headers
 * `<msr/surface.h>` and `<msr/surface_wayland.h>`.
 *
 * The runtime calls the freestanding libc entry points (`write`, `mmap`, ...)
 * through `__msr_rt_*` aliases so including the header cannot collide with a
 * workspace declaration of the same POSIX name. `LIBC_CALLS` maps those
 * aliases onto the shared runtime labels.
 */

/** Public surface ABI, portable across backends. */
export const SURFACE_HEADER = `
#ifndef MSR_SURFACE_H
#define MSR_SURFACE_H

/*
 * One surface ABI for every render target.
 *
 * A backend hands back a pixel buffer in 32-bit ARGB8888 (0xAARRGGBB in a
 * little-endian word, so bytes are B,G,R,A) plus its stride. Drawing code
 * writes pixels, calls msr_surface_present(), and reads input through
 * msr_surface_poll()/wait(). The Wayland backend currently implements this
 * ABI on Linux x86-64; UEFI GOP and Win32 map onto the same calls.
 */

#define MSR_SURFACE_OK 0
#define MSR_SURFACE_ERROR (-1)

#define MSR_SURFACE_ARGB8888 0
#define MSR_SURFACE_XRGB8888 1

#define MSR_EVENT_NONE 0
#define MSR_EVENT_CLOSE 1
#define MSR_EVENT_CONFIGURE 2
#define MSR_EVENT_KEY 3
#define MSR_EVENT_POINTER 4

typedef struct msr_event {
  int type;
  int x;
  int y;
  int width;
  int height;
  unsigned int key;
  unsigned int button;
} msr_event;

typedef struct msr_surface msr_surface;

msr_surface *msr_surface_create(const char *title, int width, int height);
msr_surface *msr_surface_create_on(const char *display,
                                       const char *title,
                                       int width, int height);
int msr_surface_width(const msr_surface *s);
int msr_surface_height(const msr_surface *s);
int msr_surface_stride(const msr_surface *s);
unsigned int *msr_surface_pixels(msr_surface *s);
int msr_surface_present(msr_surface *s);
int msr_surface_wait_frame(msr_surface *s, int timeout_ms);
int msr_surface_poll(msr_surface *s, msr_event *event);
int msr_surface_wait(msr_surface *s, msr_event *event);
void msr_surface_destroy(msr_surface *s);
const char *msr_surface_error(void);

#if defined(__x86_64__) && !defined(__UEFI__)
#include <msr/surface_wayland.h>
#endif

#endif
`;

/**
 * Wayland implementation. `wl_shm` gives shared pixels, `xdg-shell` gives a
 * toplevel window, and `wl_display.sync` provides the roundtrips the client
 * needs during setup. Two shm buffers rotate so a present never rewrites the
 * pixels the compositor may still be reading.
 */
export const WAYLAND_IMPL = `
#ifndef MSR_SURFACE_WAYLAND_H
#define MSR_SURFACE_WAYLAND_H

/* Freestanding runtime entry points (mapped by LIBC_CALLS). */
int __msr_rt_socket(int domain, int type, int protocol);
int __msr_rt_connect(int fd, void *addr, int len);
int __msr_rt_sendmsg(int fd, void *msg, int flags);
int __msr_rt_recvmsg(int fd, void *msg, int flags);
int __msr_rt_poll(void *fds, int nfds, int timeout);
int __msr_rt_memfd_create(void *name, int flags);
int __msr_rt_ftruncate(int fd, unsigned long length);
void *__msr_rt_mmap(void *addr, unsigned long len, int prot, int flags,
                      int fd, unsigned long offset);
int __msr_rt_munmap(void *addr, unsigned long len);
int __msr_rt_open(void *path, int flags, int mode);
int __msr_rt_read(int fd, void *buf, int len);
int __msr_rt_write(int fd, void *buf, int len);
int __msr_rt_close(int fd);
void *__msr_rt_malloc(unsigned long size);
void __msr_rt_free(void *ptr);
int __msr_rt_strlen(const char *s);
void *__msr_rt_memcpy(void *dst, void *src, unsigned long n);
void *__msr_rt_memset(void *dst, int value, unsigned long n);

struct msr_surface {
  int fd;
  int next_id;
  int registry;
  int compositor;
  int shm;
  int wm_base;
  int surface;
  int xdg_surface;
  int toplevel;
  int pool;
  int buffer0;
  int buffer1;
  int frame_id;
  int frame_pending;
  int sync_id;
  int seat;
  int pointer;
  int keyboard;
  int pointer_x;
  int pointer_y;
  int width;
  int height;
  int stride;
  int one_size;
  int configured;
  int config_serial;
  int back;
  int busy0;
  int busy1;
  int failed;
  int closed;
  int synced;
  int has_event;
  int event_type;
  int event_x;
  int event_y;
  int event_width;
  int event_height;
  unsigned int event_key;
  unsigned int event_button;
  unsigned char *base;
  unsigned char *pixels;
  unsigned char *title;
  unsigned char *in;
  int have;
  unsigned char *out;
  int out_len;
  int opcode;
};

static char *msr_surface_error_text = "ok";

const char *msr_surface_error(void) {
  return msr_surface_error_text;
}

static unsigned int msr_ld32(unsigned char *b, int off) {
  return (unsigned int)b[off] | ((unsigned int)b[off + 1] << 8) |
    ((unsigned int)b[off + 2] << 16) | ((unsigned int)b[off + 3] << 24);
}

static void msr_st32(unsigned char *b, int off, unsigned int v) {
  b[off] = (unsigned char)(v & 255);
  b[off + 1] = (unsigned char)((v >> 8) & 255);
  b[off + 2] = (unsigned char)((v >> 16) & 255);
  b[off + 3] = (unsigned char)((v >> 24) & 255);
}

static void msr_st64(unsigned char *b, int off, unsigned long v) {
  msr_st32(b, off, (unsigned int)(v & 0xffffffff));
  msr_st32(b, off + 4, (unsigned int)(v >> 32));
}

static int msr_copy(char *dst, const char *src, int cap) {
  int i = 0;
  while (src[i] && i < cap - 1) {
    dst[i] = src[i];
    i = i + 1;
  }
  dst[i] = 0;
  return i;
}

static int msr_streq(const char *a, const char *b) {
  int i = 0;
  while (a[i] && b[i]) {
    if (a[i] != b[i]) return 0;
    i = i + 1;
  }
  return a[i] == b[i];
}

/* Read one variable from /proc/self/environ. The static image has no libc
 * getenv, and the surface must not make the caller thread envp through main. */
static int msr_getenv(const char *name, char *out, int cap) {
  int fd = __msr_rt_open("/proc/self/environ", 0, 0);
  if (fd < 0) return 0;
  unsigned char *buf = (unsigned char *)__msr_rt_malloc(65536);
  if (!buf) {
    __msr_rt_close(fd);
    return 0;
  }
  int n = __msr_rt_read(fd, buf, 65535);
  __msr_rt_close(fd);
  if (n <= 0) {
    __msr_rt_free(buf);
    return 0;
  }
  buf[n] = 0;
  int i = 0;
  while (i < n) {
    int start = i;
    while (i < n && buf[i]) i = i + 1;
    int j = 0;
    int match = 1;
    while (name[j]) {
      if (start + j >= i || (char)buf[start + j] != name[j]) {
        match = 0;
        break;
      }
      j = j + 1;
    }
    if (match && start + j < i && buf[start + j] == '=') {
      int k = start + j + 1;
      int m = 0;
      while (k < i && m < cap - 1) {
        out[m] = (char)buf[k];
        m = m + 1;
        k = k + 1;
      }
      out[m] = 0;
      __msr_rt_free(buf);
      return 1;
    }
    i = i + 1;
  }
  __msr_rt_free(buf);
  return 0;
}

static void msr_msg_start(struct msr_surface *s, int obj, int op) {
  s->out_len = 8;
  s->opcode = op;
  msr_st32(s->out, 0, (unsigned int)obj);
  msr_st32(s->out, 4, 0);
}

static void msr_msg_end(struct msr_surface *s) {
  msr_st32(s->out, 4,
    ((unsigned int)s->out_len << 16) | (unsigned int)s->opcode);
}

static void msr_wu32(struct msr_surface *s, unsigned int v) {
  msr_st32(s->out, s->out_len, v);
  s->out_len = s->out_len + 4;
}

static void msr_wstr(struct msr_surface *s, const char *str) {
  int n = __msr_rt_strlen(str) + 1;
  msr_wu32(s, (unsigned int)n);
  int i = 0;
  while (i < n) {
    s->out[s->out_len + i] = (unsigned char)str[i];
    i = i + 1;
  }
  s->out_len = s->out_len + ((n + 3) & ~3);
}

/* A file descriptor travels only in the SCM_RIGHTS control message; unlike
 * object ids and integers it has no word in the payload. */
static int msr_send(struct msr_surface *s, int pass_fd) {
  if (pass_fd < 0) {
    return __msr_rt_write(s->fd, s->out, s->out_len);
  }
  unsigned char iov_buf[24];
  unsigned char msg_buf[64];
  unsigned char ctrl[64];
  int i = 0;
  while (i < 64) {
    ctrl[i] = 0;
    i = i + 1;
  }
  msr_st64(iov_buf, 0, (unsigned long)s->out);
  msr_st64(iov_buf, 8, (unsigned long)s->out_len);
  msr_st64(msg_buf, 0, 0);
  msr_st64(msg_buf, 8, 0);
  msr_st64(msg_buf, 16, (unsigned long)iov_buf);
  msr_st64(msg_buf, 24, 1);
  msr_st64(msg_buf, 32, (unsigned long)ctrl);
  msr_st64(msg_buf, 40, 24);
  msr_st64(msg_buf, 48, 0);
  msr_st64(ctrl, 0, 20);
  msr_st32(ctrl, 8, 1);
  msr_st32(ctrl, 12, 1);
  msr_st32(ctrl, 16, (unsigned int)pass_fd);
  return __msr_rt_sendmsg(s->fd, msg_buf, 0);
}

static int msr_pump(struct msr_surface *s, int block);

static int msr_roundtrip(struct msr_surface *s) {
  int id = s->next_id;
  s->next_id = s->next_id + 1;
  s->sync_id = id;
  s->synced = 0;
  msr_msg_start(s, 1, 0);
  msr_wu32(s, (unsigned int)id);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;
  int guard = 0;
  while (!s->synced && !s->failed && guard < 10000) {
    msr_pump(s, 1);
    guard = guard + 1;
  }
  return s->synced ? 0 : -1;
}

static void msr_bind(struct msr_surface *s, unsigned int name,
                       const char *iface, unsigned int version) {
  int id = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->registry, 0);
  msr_wu32(s, name);
  msr_wstr(s, iface);
  if (msr_streq(iface, "wl_compositor")) {
    s->compositor = id;
    msr_wu32(s, version > 4 ? 4 : version);
  } else if (msr_streq(iface, "wl_shm")) {
    s->shm = id;
    msr_wu32(s, 1);
  } else if (msr_streq(iface, "xdg_wm_base")) {
    s->wm_base = id;
    msr_wu32(s, version > 2 ? 2 : version);
  } else if (msr_streq(iface, "wl_seat")) {
    s->seat = id;
    msr_wu32(s, version > 5 ? 5 : version);
  } else {
    s->next_id = id;
    return;
  }
  msr_wu32(s, (unsigned int)id);
  msr_msg_end(s);
  msr_send(s, -1);
}

static void msr_push_event(struct msr_surface *s, int type,
                             int x, int y, int w, int h,
                             unsigned int key, unsigned int button) {
  s->has_event = 1;
  s->event_type = type;
  s->event_x = x;
  s->event_y = y;
  s->event_width = w;
  s->event_height = h;
  s->event_key = key;
  s->event_button = button;
}

static void msr_dispatch(struct msr_surface *s, int obj, int op,
                           unsigned char *p, int len) {
  if (obj == 1 && op == 0) {
    s->failed = 1;
    msr_surface_error_text = "Wayland display error";
    return;
  }
  if (obj == 1 && op == 1) return;
  if (obj == s->registry && op == 0) {
    unsigned int name = msr_ld32(p, 0);
    unsigned int slen = msr_ld32(p, 4);
    char *iface = (char *)(p + 8);
    unsigned int padded = (slen + 3) & ~3;
    unsigned int ver = msr_ld32(p, 8 + (int)padded);
    msr_bind(s, name, iface, ver);
    return;
  }
  if (obj == s->wm_base && op == 0) {
    unsigned int serial = msr_ld32(p, 0);
    msr_msg_start(s, s->wm_base, 3);
    msr_wu32(s, serial);
    msr_msg_end(s);
    msr_send(s, -1);
    return;
  }
  if (obj == s->seat && op == 0) {
    unsigned int caps = msr_ld32(p, 0);
    if ((caps & 1) && !s->pointer) {
      s->pointer = s->next_id;
      s->next_id = s->next_id + 1;
      msr_msg_start(s, s->seat, 0);
      msr_wu32(s, (unsigned int)s->pointer);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if ((caps & 2) && !s->keyboard) {
      s->keyboard = s->next_id;
      s->next_id = s->next_id + 1;
      msr_msg_start(s, s->seat, 1);
      msr_wu32(s, (unsigned int)s->keyboard);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    return;
  }
  if (obj == s->pointer) {
    if (op == 0) {
      s->pointer_x = (int)msr_ld32(p, 8) / 256;
      s->pointer_y = (int)msr_ld32(p, 12) / 256;
      return;
    }
    if (op == 2) {
      s->pointer_x = (int)msr_ld32(p, 0) / 256;
      s->pointer_y = (int)msr_ld32(p, 4) / 256;
      msr_push_event(s, MSR_EVENT_POINTER, s->pointer_x, s->pointer_y,
                       0, 0, 0, 0);
      return;
    }
    if (op == 3) {
      msr_push_event(s, MSR_EVENT_POINTER, s->pointer_x, s->pointer_y,
                       0, 0, 0, msr_ld32(p, 8));
      return;
    }
    return;
  }
  if (obj == s->keyboard) {
    if (op == 3) {
      unsigned int key = msr_ld32(p, 8);
      unsigned int state = msr_ld32(p, 12);
      if (state == 1) {
        if (key == 1) {
          s->closed = 1;
          msr_push_event(s, MSR_EVENT_CLOSE, 0, 0, s->width, s->height, 0, 0);
        } else {
          msr_push_event(s, MSR_EVENT_KEY, 0, 0, 0, 0, key, 0);
        }
      }
      return;
    }
    return;
  }
  if (obj == s->xdg_surface && op == 0) {
    s->config_serial = (int)msr_ld32(p, 0);
    s->configured = 1;
    msr_msg_start(s, s->xdg_surface, 4);
    msr_wu32(s, (unsigned int)s->config_serial);
    msr_msg_end(s);
    msr_send(s, -1);
    msr_push_event(s, MSR_EVENT_CONFIGURE, 0, 0, s->width, s->height, 0, 0);
    return;
  }
  if (obj == s->toplevel && op == 0) {
    /* Width/height are a suggestion; the current shm buffers keep their
     * size. Report the event so the app can redraw. */
    msr_push_event(s, MSR_EVENT_CONFIGURE, 0, 0, s->width, s->height, 0, 0);
    return;
  }
  if (obj == s->toplevel && op == 1) {
    s->closed = 1;
    msr_push_event(s, MSR_EVENT_CLOSE, 0, 0, s->width, s->height, 0, 0);
    return;
  }
  if (obj == s->buffer0 && op == 0) {
    s->busy0 = 0;
    return;
  }
  if (obj == s->buffer1 && op == 0) {
    s->busy1 = 0;
    return;
  }
  if (obj == s->frame_id && op == 0) {
    s->frame_pending = 0;
    return;
  }
  if (obj == s->sync_id && op == 0) {
    s->synced = 1;
    return;
  }
}

static int msr_pump_timeout(struct msr_surface *s, int timeout_ms) {
  unsigned char pfd[8];
  msr_st32(pfd, 0, (unsigned int)s->fd);
  msr_st32(pfd, 4, 1);
  int r = __msr_rt_poll(pfd, 1, timeout_ms);
  if (r <= 0) return 0;
  unsigned char iov_buf[24];
  unsigned char msg_buf[64];
  unsigned char ctrl[64];
  int i = 0;
  while (i < 64) {
    ctrl[i] = 0;
    i = i + 1;
  }
  msr_st64(iov_buf, 0, (unsigned long)(s->in + s->have));
  msr_st64(iov_buf, 8, (unsigned long)(65536 - s->have));
  msr_st64(msg_buf, 0, 0);
  msr_st64(msg_buf, 8, 0);
  msr_st64(msg_buf, 16, (unsigned long)iov_buf);
  msr_st64(msg_buf, 24, 1);
  msr_st64(msg_buf, 32, (unsigned long)ctrl);
  msr_st64(msg_buf, 40, 64);
  msr_st64(msg_buf, 48, 0);
  int n = __msr_rt_recvmsg(s->fd, msg_buf, 0);
  if (n <= 0) {
    s->failed = 1;
    msr_surface_error_text = "Wayland connection closed";
    return 0;
  }
  s->have = s->have + n;
  int off = 0;
  while (off + 8 <= s->have) {
    int obj = (int)msr_ld32(s->in, off);
    unsigned int hdr = msr_ld32(s->in, off + 4);
    int size = (int)(hdr >> 16);
    int op = (int)(hdr & 65535);
    if (size < 8 || off + size > s->have) break;
    msr_dispatch(s, obj, op, s->in + off + 8, size - 8);
    off = off + size;
  }
  if (off > 0) {
    int left = s->have - off;
    int j = 0;
    while (j < left) {
      s->in[j] = s->in[off + j];
      j = j + 1;
    }
    s->have = left;
  }
  return 1;
}

static int msr_pump(struct msr_surface *s, int block) {
  return msr_pump_timeout(s, block ? 1000 : 0);
}

static int msr_connect(struct msr_surface *s, const char *path) {
  s->fd = __msr_rt_socket(1, 1, 0);
  if (s->fd < 0) {
    msr_surface_error_text = "socket(AF_UNIX) failed";
    return -1;
  }
  unsigned char addr[110];
  int i = 0;
  while (i < 110) {
    addr[i] = 0;
    i = i + 1;
  }
  addr[0] = 1;
  i = 0;
  while (path[i] && i < 107) {
    addr[2 + i] = (unsigned char)path[i];
    i = i + 1;
  }
  if (__msr_rt_connect(s->fd, addr, 110) < 0) {
    msr_surface_error_text = "connect to Wayland display failed";
    return -1;
  }
  return 0;
}

static int msr_display_path(char *path, int cap) {
  char dir[200];
  char name[80];
  if (!msr_getenv("XDG_RUNTIME_DIR", dir, 200)) {
    msr_surface_error_text = "XDG_RUNTIME_DIR is not set";
    return -1;
  }
  if (!msr_getenv("WAYLAND_DISPLAY", name, 80)) {
    msr_copy(name, "wayland-0", 80);
  }
  if (name[0] == '/') return msr_copy(path, name, cap) > 0 ? 0 : -1;
  int n = msr_copy(path, dir, cap);
  if (n >= cap - 1) return -1;
  path[n] = '/';
  path[n + 1] = 0;
  msr_copy(path + n + 1, name, cap - n - 1);
  return 0;
}

static int msr_setup_shm(struct msr_surface *s) {
  s->one_size = s->stride * s->height;
  int total = s->one_size * 2;
  int mfd = __msr_rt_memfd_create("msr-surface", 1);
  if (mfd < 0) {
    msr_surface_error_text = "memfd_create failed";
    return -1;
  }
  if (__msr_rt_ftruncate(mfd, (unsigned long)total) < 0) {
    msr_surface_error_text = "ftruncate of shm pool failed";
    return -1;
  }
  s->base = (unsigned char *)__msr_rt_mmap(0, (unsigned long)total, 3, 1, mfd, 0);
  if (((unsigned long)s->base >> 48) == 0xffff) {
    msr_surface_error_text = "mmap of shm pool failed";
    return -1;
  }

  s->pool = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->shm, 0);
  msr_wu32(s, (unsigned int)s->pool);
  msr_wu32(s, (unsigned int)total);
  msr_msg_end(s);
  if (msr_send(s, mfd) < 0) {
    msr_surface_error_text = "wl_shm.create_pool failed";
    return -1;
  }

  s->buffer0 = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->pool, 0);
  msr_wu32(s, (unsigned int)s->buffer0);
  msr_wu32(s, 0);
  msr_wu32(s, (unsigned int)s->width);
  msr_wu32(s, (unsigned int)s->height);
  msr_wu32(s, (unsigned int)s->stride);
  msr_wu32(s, MSR_SURFACE_ARGB8888);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  s->buffer1 = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->pool, 0);
  msr_wu32(s, (unsigned int)s->buffer1);
  msr_wu32(s, (unsigned int)s->one_size);
  msr_wu32(s, (unsigned int)s->width);
  msr_wu32(s, (unsigned int)s->height);
  msr_wu32(s, (unsigned int)s->stride);
  msr_wu32(s, MSR_SURFACE_ARGB8888);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  s->back = 0;
  s->pixels = s->base;
  return 0;
}

static int msr_setup_xdg(struct msr_surface *s) {
  s->surface = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->compositor, 0);
  msr_wu32(s, (unsigned int)s->surface);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  s->xdg_surface = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->wm_base, 2);
  msr_wu32(s, (unsigned int)s->xdg_surface);
  msr_wu32(s, (unsigned int)s->surface);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  s->toplevel = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, s->xdg_surface, 1);
  msr_wu32(s, (unsigned int)s->toplevel);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  msr_msg_start(s, s->toplevel, 2);
  msr_wstr(s, (char *)s->title);
  msr_msg_end(s);
  msr_send(s, -1);

  msr_msg_start(s, s->toplevel, 3);
  msr_wstr(s, "msr");
  msr_msg_end(s);
  msr_send(s, -1);

  msr_msg_start(s, s->xdg_surface, 3);
  msr_wu32(s, 0);
  msr_wu32(s, 0);
  msr_wu32(s, (unsigned int)s->width);
  msr_wu32(s, (unsigned int)s->height);
  msr_msg_end(s);
  msr_send(s, -1);

  msr_msg_start(s, s->surface, 6);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  int guard = 0;
  while (!s->configured && !s->failed && guard < 10000) {
    msr_pump(s, 1);
    guard = guard + 1;
  }
  if (!s->configured) {
    if (!s->failed) msr_surface_error_text = "no xdg_surface configure event";
    return -1;
  }
  return 0;
}

msr_surface *msr_surface_create_on(const char *display,
                                       const char *title,
                                       int width, int height) {
  if (width <= 0 || height <= 0) {
    msr_surface_error_text = "surface size must be positive";
    return 0;
  }
  char path[256];
  if (display) {
    msr_copy(path, display, 256);
  } else if (msr_display_path(path, 256) < 0) {
    return 0;
  }

  struct msr_surface *s =
    (struct msr_surface *)__msr_rt_malloc(sizeof(struct msr_surface));
  if (!s) {
    msr_surface_error_text = "out of memory for surface";
    return 0;
  }
  __msr_rt_memset(s, 0, sizeof(struct msr_surface));
  s->width = width;
  s->height = height;
  s->stride = width * 4;
  s->next_id = 2;
  s->in = (unsigned char *)__msr_rt_malloc(65536);
  s->out = (unsigned char *)__msr_rt_malloc(4096);
  const char *name = title ? title : "msr surface";
  s->title = (unsigned char *)__msr_rt_malloc(__msr_rt_strlen(name) + 1);
  if (!s->in || !s->out || !s->title) {
    msr_surface_error_text = "out of memory for surface state";
    msr_surface_destroy(s);
    return 0;
  }
  msr_copy((char *)s->title, name, __msr_rt_strlen(name) + 1);

  if (msr_connect(s, path) < 0) {
    msr_surface_destroy(s);
    return 0;
  }

  s->registry = s->next_id;
  s->next_id = s->next_id + 1;
  msr_msg_start(s, 1, 1);
  msr_wu32(s, (unsigned int)s->registry);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0 || msr_roundtrip(s) < 0) {
    msr_surface_error_text = "Wayland registry roundtrip failed";
    msr_surface_destroy(s);
    return 0;
  }
  if (!s->compositor || !s->shm || !s->wm_base) {
    msr_surface_error_text = "Wayland compositor lacks wl_shm or xdg_wm_base";
    msr_surface_destroy(s);
    return 0;
  }
  if (msr_setup_shm(s) < 0 || msr_setup_xdg(s) < 0) {
    msr_surface_destroy(s);
    return 0;
  }
  return s;
}

msr_surface *msr_surface_create(const char *title, int width, int height) {
  return msr_surface_create_on(0, title, width, height);
}

int msr_surface_width(const msr_surface *s) {
  return s ? s->width : 0;
}

int msr_surface_height(const msr_surface *s) {
  return s ? s->height : 0;
}

int msr_surface_stride(const msr_surface *s) {
  return s ? s->stride : 0;
}

unsigned int *msr_surface_pixels(msr_surface *s) {
  return s ? (unsigned int *)s->pixels : 0;
}

int msr_surface_present(msr_surface *s) {
  if (!s || s->failed || s->closed || !s->configured) return -1;
  int id = s->back ? s->buffer1 : s->buffer0;
  if (s->back) s->busy1 = 1; else s->busy0 = 1;

  msr_msg_start(s, s->surface, 1);
  msr_wu32(s, (unsigned int)id);
  msr_wu32(s, 0);
  msr_wu32(s, 0);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  msr_msg_start(s, s->surface, 2);
  msr_wu32(s, 0);
  msr_wu32(s, 0);
  msr_wu32(s, (unsigned int)s->width);
  msr_wu32(s, (unsigned int)s->height);
  msr_msg_end(s);
  msr_send(s, -1);

  s->frame_id = s->next_id;
  s->next_id = s->next_id + 1;
  s->frame_pending = 1;
  msr_msg_start(s, s->surface, 3);
  msr_wu32(s, (unsigned int)s->frame_id);
  msr_msg_end(s);
  msr_send(s, -1);

  msr_msg_start(s, s->surface, 6);
  msr_msg_end(s);
  if (msr_send(s, -1) < 0) return -1;

  s->back = s->back ? 0 : 1;
  s->pixels = s->base + (s->back ? s->one_size : 0);
  return 0;
}

int msr_surface_wait_frame(msr_surface *s, int timeout_ms) {
  if (!s || s->failed || s->closed) return -1;
  if (!s->frame_pending) return 0;
  if (timeout_ms < 0) timeout_ms = 0;
  while (s->frame_pending && !s->failed && !s->closed) {
    int slice = timeout_ms > 100 ? 100 : timeout_ms;
    msr_pump_timeout(s, slice);
    timeout_ms = timeout_ms - slice;
    if (timeout_ms <= 0 && slice <= 0) break;
    if (timeout_ms <= 0) {
      /* The compositor may have queued the callback while poll returned. */
      msr_pump_timeout(s, 0);
      break;
    }
  }
  if (s->failed || s->closed) return -1;
  return s->frame_pending ? 0 : 1;
}

int msr_surface_poll(msr_surface *s, msr_event *event) {
  if (!s) return -1;
  msr_pump(s, 0);
  if (s->failed) return -1;
  if (!s->has_event) return 0;
  if (event) {
    event->type = s->event_type;
    event->x = s->event_x;
    event->y = s->event_y;
    event->width = s->event_width;
    event->height = s->event_height;
    event->key = s->event_key;
    event->button = s->event_button;
  }
  s->has_event = 0;
  return 1;
}

int msr_surface_wait(msr_surface *s, msr_event *event) {
  if (!s) return -1;
  while (!s->has_event && !s->failed) {
    msr_pump(s, 1);
  }
  if (s->failed) return -1;
  if (event) {
    event->type = s->event_type;
    event->x = s->event_x;
    event->y = s->event_y;
    event->width = s->event_width;
    event->height = s->event_height;
    event->key = s->event_key;
    event->button = s->event_button;
  }
  s->has_event = 0;
  return 1;
}

void msr_surface_destroy(msr_surface *s) {
  if (!s) return;
  if (s->fd >= 0 && s->next_id > 2) {
    if (s->buffer0) {
      msr_msg_start(s, s->buffer0, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->buffer1) {
      msr_msg_start(s, s->buffer1, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->pool) {
      msr_msg_start(s, s->pool, 1);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->toplevel) {
      msr_msg_start(s, s->toplevel, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->xdg_surface) {
      msr_msg_start(s, s->xdg_surface, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->surface) {
      msr_msg_start(s, s->surface, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    if (s->wm_base) {
      msr_msg_start(s, s->wm_base, 0);
      msr_msg_end(s);
      msr_send(s, -1);
    }
    msr_roundtrip(s);
  }
  if (s->fd >= 0) __msr_rt_close(s->fd);
  if (s->base) __msr_rt_munmap(s->base, (unsigned long)(s->one_size * 2));
  if (s->in) __msr_rt_free(s->in);
  if (s->out) __msr_rt_free(s->out);
  if (s->title) __msr_rt_free(s->title);
  __msr_rt_free(s);
}

#endif
`;

/**
 * Built-in `<msr/surface.h>`: the public ABI with the backend implementation
 * inlined under the x86-64 Linux guard. The preprocessor does not recurse into
 * a built-in header, so a nested `#include` cannot pull the backend in; the
 * textual combination keeps the header a single resolvable unit.
 */
export const SURFACE_BUILTIN = SURFACE_HEADER.replace(
  '#include <msr/surface_wayland.h>', WAYLAND_IMPL);
