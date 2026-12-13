#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach.h>
#include <mach/task_policy.h>
#include <math.h>
#include <netinet/in.h>
#include <pthread/qos.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#if defined(__arm64__) || defined(__aarch64__)
typedef CFTypeRef IOAVServiceRef;
extern IOAVServiceRef IOAVServiceCreateWithService(CFAllocatorRef allocator, io_service_t service);
extern IOReturn IOAVServiceReadI2C(
    IOAVServiceRef service,
    uint32_t chipAddress,
    uint32_t dataAddress,
    void *outputBuffer,
    uint32_t outputBufferSize
);
extern IOReturn IOAVServiceWriteI2C(
    IOAVServiceRef service,
    uint32_t chipAddress,
    uint32_t dataAddress,
    void *inputBuffer,
    uint32_t inputBufferSize
);
#else
#include <IOKit/graphics/IOGraphicsLib.h>
#include <IOKit/i2c/IOI2CInterface.h>
#endif

#define DDC_CHIP_ADDR 0x37
#define DDC_DATA_ADDR 0x51
#define MAX_SERVICES  12
#define MAX_GAMMA_SLOTS 16

typedef struct {
    char *buf;
    size_t cap;
    size_t len;
    bool overflow;
} JsonOut;

static void jappend(JsonOut *j, const char *s, size_t n) {
    if (!j || !j->buf || j->cap == 0 || n == 0) return;
    if (j->len >= j->cap - 1) {
        j->overflow = true;
        return;
    }
    size_t avail = j->cap - 1 - j->len;
    if (n > avail) {
        j->overflow = true;
    }
    size_t copy_n = n < avail ? n : avail;
    memcpy(j->buf + j->len, s, copy_n);
    j->len += copy_n;
    j->buf[j->len] = '\0';
}

static void jputs(JsonOut *j, const char *s) {
    if (s) jappend(j, s, strlen(s));
}

static void jprintf(JsonOut *j, const char *fmt, ...) {
    if (!j || !j->buf || j->cap == 0) return;
    if (j->len >= j->cap - 1) {
        j->overflow = true;
        return;
    }
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(j->buf + j->len, j->cap - j->len, fmt, ap);
    va_end(ap);
    if (n < 0) {
        j->overflow = true;
        return;
    }
    size_t adv = (size_t)n;
    if (j->len + adv >= j->cap) {
        j->len = j->cap - 1;
        j->overflow = true;
    } else {
        j->len += adv;
    }
}

static void jrefresh_hz(JsonOut *j, double hz) {
    if (isfinite(hz) && hz > 0.0) {
        long long rounded = llround(hz);
        if (rounded > 0) {
            jprintf(j, "%lld", rounded);
            return;
        }
    }
    jputs(j, "null");
}

static void jesc(JsonOut *j, const char *s) {
    jputs(j, "\"");
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            char tmp[8];
            if (*p == '"') jputs(j, "\\\"");
            else if (*p == '\\') jputs(j, "\\\\");
            else if (*p == '\n') jputs(j, "\\n");
            else if (*p == '\r') jputs(j, "\\r");
            else if (*p == '\t') jputs(j, "\\t");
            else if (*p < 0x20) {
                snprintf(tmp, sizeof(tmp), "\\u%04x", *p);
                jputs(j, tmp);
            } else {
                jappend(j, (const char *)p, 1);
            }
        }
    }
    jputs(j, "\"");
}

static bool decode_pnp_u32(uint32_t raw, char out[4]) {
    uint16_t v = (uint16_t)(raw & 0xFFFF);
    if (v == 0) {
        out[0] = '\0';
        return false;
    }
    uint8_t c1 = (uint8_t)((v >> 10) & 0x1F);
    uint8_t c2 = (uint8_t)((v >> 5) & 0x1F);
    uint8_t c3 = (uint8_t)(v & 0x1F);
    if (c1 < 1 || c1 > 26 || c2 < 1 || c2 > 26 || c3 < 1 || c3 > 26) {
        out[0] = '\0';
        return false;
    }
    out[0] = (char)('A' + c1 - 1);
    out[1] = (char)('A' + c2 - 1);
    out[2] = (char)('A' + c3 - 1);
    out[3] = '\0';
    return true;
}

static const char *derive_aspect_ratio(size_t w, size_t h) {
    if (w == 0 || h == 0) return "16:9";
    double r = (double)w / (double)h;
    if (r >= 3.1) return "32:9";
    if (r >= 2.1) return "21:9";
    if (r >= 1.55) return "16:9";
    return "16:10";
}

typedef struct {
    CGDirectDisplayID id;
    int pct;
} GammaState;

static GammaState g_gamma_states[MAX_GAMMA_SLOTS];
static int g_gamma_count = 0;

static void remember_gamma(CGDirectDisplayID id, int pct) {
    for (int i = 0; i < g_gamma_count; i++) {
        if (g_gamma_states[i].id == id) {
            g_gamma_states[i].pct = pct;
            return;
        }
    }
    if (g_gamma_count < MAX_GAMMA_SLOTS) {
        g_gamma_states[g_gamma_count].id = id;
        g_gamma_states[g_gamma_count].pct = pct;
        g_gamma_count++;
    }
}

static int recall_gamma(CGDirectDisplayID id) {
    for (int i = 0; i < g_gamma_count; i++) {
        if (g_gamma_states[i].id == id) return g_gamma_states[i].pct;
    }
    return 100;
}

typedef struct {
    int index;
    char location[64];
    char bus_key[32];
    char product_name[64];
    uint32_t vendor_id;
    uint32_t product_id;
    uint32_t serial_num;
    bool has_display_attrs;
    uint64_t registry_id;
    io_service_t service;
} AvEndpoint;

typedef struct {
    char bus_key[32];
    char product_name[64];
    uint32_t vendor_id;
    uint32_t product_id;
    uint32_t serial_num;
} FbDisplayMeta;

#if defined(__arm64__) || defined(__aarch64__)
typedef IOAVServiceRef DdcHandle;
#else
typedef struct {
    io_service_t i2c_svc;
    IOI2CConnectRef connect;
} IntelI2cHandle;
typedef IntelI2cHandle *DdcHandle;
#endif

typedef struct {
    bool valid;
    int service_index;
    uint64_t registry_id;
    DdcHandle handle;
} CachedDdcEndpoint;

static CachedDdcEndpoint g_cached_ddc = { false, -1, 0, NULL };

static void extract_bus_key(const char *raw, char out[32]) {
    out[0] = '\0';
    if (!raw || !raw[0]) return;
    size_t len = 0;
    while (raw[len] && raw[len] != ':' && raw[len] != '@' && len < 31) {
        out[len] = raw[len];
        len++;
    }
    out[len] = '\0';
    if (strncmp(out, "dcpext", 6) == 0) {
        char tmp[32];
        snprintf(tmp, sizeof(tmp), "dispext%s", out + 6);
        snprintf(out, 32, "%s", tmp);
    } else if (strcmp(out, "dcp") == 0) {
        snprintf(out, 32, "disp0");
    }
}

static uint32_t cf_dict_get_u32(CFDictionaryRef dict, CFStringRef key) {
    if (!dict) return 0;
    CFTypeRef val = CFDictionaryGetValue(dict, key);
    if (!val || CFGetTypeID(val) != CFNumberGetTypeID()) return 0;
    int64_t num = 0;
    if (!CFNumberGetValue((CFNumberRef)val, kCFNumberSInt64Type, &num) || num < 0) return 0;
    return (uint32_t)num;
}

static bool cf_dict_get_str(CFDictionaryRef dict, CFStringRef key, char *buf, size_t cap) {
    if (!dict || !buf || cap == 0) return false;
    buf[0] = '\0';
    CFTypeRef val = CFDictionaryGetValue(dict, key);
    if (!val || CFGetTypeID(val) != CFStringGetTypeID()) return false;
    return CFStringGetCString((CFStringRef)val, buf, (CFIndex)cap, kCFStringEncodingUTF8) && buf[0] != '\0';
}

static int enumerate_fb_display_meta(FbDisplayMeta *out, int max_out) {
#if defined(__arm64__) || defined(__aarch64__)
    io_iterator_t iter = 0;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOMobileFramebuffer"), &iter) != kIOReturnSuccess) {
        return 0;
    }
    int count = 0;
    io_service_t fb;
    while ((fb = IOIteratorNext(iter)) != 0) {
        if (count >= max_out) {
            IOObjectRelease(fb);
            continue;
        }
        CFTypeRef attrs = IORegistryEntryCreateCFProperty(fb, CFSTR("DisplayAttributes"), kCFAllocatorDefault, 0);
        if (attrs && CFGetTypeID(attrs) == CFDictionaryGetTypeID()) {
            CFTypeRef prod = CFDictionaryGetValue((CFDictionaryRef)attrs, CFSTR("ProductAttributes"));
            if (prod && CFGetTypeID(prod) == CFDictionaryGetTypeID()) {
                FbDisplayMeta *m = &out[count];
                memset(m, 0, sizeof(*m));
                m->vendor_id = cf_dict_get_u32((CFDictionaryRef)prod, CFSTR("LegacyManufacturerID"));
                m->product_id = cf_dict_get_u32((CFDictionaryRef)prod, CFSTR("ProductID"));
                m->serial_num = cf_dict_get_u32((CFDictionaryRef)prod, CFSTR("SerialNumber"));
                cf_dict_get_str((CFDictionaryRef)prod, CFSTR("ProductName"), m->product_name, sizeof(m->product_name));
                io_registry_entry_t parent = IO_OBJECT_NULL;
                if (IORegistryEntryGetParentEntry(fb, kIOServicePlane, &parent) == kIOReturnSuccess && parent != IO_OBJECT_NULL) {
                    io_name_t pname;
                    if (IORegistryEntryGetName(parent, pname) == kIOReturnSuccess) {
                        extract_bus_key(pname, m->bus_key);
                    }
                    IOObjectRelease(parent);
                }
                if (m->vendor_id != 0 || m->product_name[0] != '\0') {
                    count++;
                }
            }
        }
        if (attrs) CFRelease(attrs);
        IOObjectRelease(fb);
    }
    IOObjectRelease(iter);
    return count;
#else
    (void)out;
    (void)max_out;
    return 0;
#endif
}

static bool lookup_fb_product_name(
    const FbDisplayMeta *fbs,
    int fb_count,
    uint32_t vendor,
    uint32_t model,
    uint32_t serial,
    char *out,
    size_t cap
) {
    if (!fbs || fb_count <= 0 || !out || cap == 0) return false;
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < fb_count; i++) {
            if (!fbs[i].product_name[0]) continue;
            if ((fbs[i].vendor_id & 0xFFFF) != (vendor & 0xFFFF)) continue;
            if ((fbs[i].product_id & 0xFFFF) != (model & 0xFFFF)) continue;
            if (pass == 0 && serial != 0 && fbs[i].serial_num != serial) continue;
            snprintf(out, cap, "%s", fbs[i].product_name);
            return true;
        }
    }
    return false;
}

static int enumerate_endpoints(AvEndpoint *out, int max_out) {
    io_iterator_t iter = 0;
#if defined(__arm64__) || defined(__aarch64__)
    FbDisplayMeta fbs[MAX_SERVICES];
    int fb_count = enumerate_fb_display_meta(fbs, MAX_SERVICES);
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("DCPAVServiceProxy"), &iter) != kIOReturnSuccess) {
        return 0;
    }
    int count = 0;
    io_service_t svc;
    while ((svc = IOIteratorNext(iter)) != 0) {
        if (count >= max_out) {
            IOObjectRelease(svc);
            continue;
        }
        AvEndpoint *ep = &out[count];
        memset(ep, 0, sizeof(*ep));
        ep->index = count;
        ep->service = svc;
        (void)IORegistryEntryGetRegistryEntryID(svc, &ep->registry_id);
        snprintf(ep->location, sizeof(ep->location), "Unknown");
        CFTypeRef loc = IORegistryEntryCreateCFProperty(svc, CFSTR("Location"), kCFAllocatorDefault, 0);
        if (loc && CFGetTypeID(loc) == CFStringGetTypeID()) {
            CFStringGetCString((CFStringRef)loc, ep->location, sizeof(ep->location), kCFStringEncodingUTF8);
        }
        if (loc) CFRelease(loc);
        io_registry_entry_t parent = IO_OBJECT_NULL;
        if (IORegistryEntryGetParentEntry(svc, kIOServicePlane, &parent) == kIOReturnSuccess && parent != IO_OBJECT_NULL) {
            io_name_t pname;
            if (IORegistryEntryGetName(parent, pname) == kIOReturnSuccess) {
                extract_bus_key(pname, ep->bus_key);
            }
            IOObjectRelease(parent);
        }
        if (ep->bus_key[0]) {
            for (int f = 0; f < fb_count; f++) {
                if (strcmp(fbs[f].bus_key, ep->bus_key) == 0) {
                    ep->vendor_id = fbs[f].vendor_id;
                    ep->product_id = fbs[f].product_id;
                    ep->serial_num = fbs[f].serial_num;
                    snprintf(ep->product_name, sizeof(ep->product_name), "%s", fbs[f].product_name);
                    ep->has_display_attrs = true;
                    break;
                }
            }
        }
        count++;
    }
    IOObjectRelease(iter);
    return count;
#else
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOFramebuffer"), &iter) != kIOReturnSuccess) {
        return 0;
    }
    int count = 0;
    io_service_t fb;
    while ((fb = IOIteratorNext(iter)) != 0) {
        bool is_builtin = false;
        CFTypeRef builtin_prop = IORegistryEntrySearchCFProperty(
            fb,
            kIOServicePlane,
            CFSTR("built-in"),
            kCFAllocatorDefault,
            kIORegistryIterateRecursively
        );
        if (builtin_prop) {
            is_builtin = true;
            CFRelease(builtin_prop);
        }
        IOItemCount bus_count = 0;
        if (IOFBGetI2CInterfaceCount(fb, &bus_count) == kIOReturnSuccess) {
            for (IOItemCount bus = 0; bus < bus_count && count < max_out; bus++) {
                io_service_t iface = IO_OBJECT_NULL;
                if (IOFBCopyI2CInterfaceForBus(fb, (IOOptionBits)bus, &iface) == kIOReturnSuccess && iface != IO_OBJECT_NULL) {
                    AvEndpoint *ep = &out[count];
                    memset(ep, 0, sizeof(*ep));
                    ep->index = count;
                    ep->service = iface;
                    (void)IORegistryEntryGetRegistryEntryID(iface, &ep->registry_id);
                    snprintf(ep->location, sizeof(ep->location), "%s", is_builtin ? "Embedded" : "External");
                    count++;
                }
            }
        }
        IOObjectRelease(fb);
    }
    IOObjectRelease(iter);
    return count;
#endif
}

static void release_endpoints(AvEndpoint *eps, int count) {
    for (int i = 0; i < count; i++) {
        IOObjectRelease(eps[i].service);
    }
}

static DdcHandle open_ddc_handle(io_service_t svc) {
#if defined(__arm64__) || defined(__aarch64__)
    return IOAVServiceCreateWithService(kCFAllocatorDefault, svc);
#else
    IOI2CConnectRef conn = NULL;
    if (IOI2CInterfaceOpen(svc, kNilOptions, &conn) != kIOReturnSuccess || !conn) {
        return NULL;
    }
    IntelI2cHandle *h = (IntelI2cHandle *)calloc(1, sizeof(IntelI2cHandle));
    if (!h) {
        IOI2CInterfaceClose(conn, kNilOptions);
        return NULL;
    }
    h->i2c_svc = svc;
    h->connect = conn;
    return h;
#endif
}

static void close_ddc_handle(DdcHandle h) {
    if (!h) return;
#if defined(__arm64__) || defined(__aarch64__)
    CFRelease(h);
#else
    if (h->connect) IOI2CInterfaceClose(h->connect, kNilOptions);
    free(h);
#endif
}

static void invalidate_cached_ddc(void) {
    if (g_cached_ddc.valid && g_cached_ddc.handle) {
        close_ddc_handle(g_cached_ddc.handle);
    }
    g_cached_ddc.valid = false;
    g_cached_ddc.service_index = -1;
    g_cached_ddc.registry_id = 0;
    g_cached_ddc.handle = NULL;
}

static void cache_ddc_handle(int service_index, uint64_t registry_id, DdcHandle handle) {
    if (g_cached_ddc.valid && g_cached_ddc.handle == handle) {
        g_cached_ddc.service_index = service_index;
        g_cached_ddc.registry_id = registry_id;
        return;
    }
    invalidate_cached_ddc();
    if (handle && registry_id != 0) {
        g_cached_ddc.valid = true;
        g_cached_ddc.service_index = service_index;
        g_cached_ddc.registry_id = registry_id;
        g_cached_ddc.handle = handle;
    }
}

static bool hw_i2c_write(DdcHandle h, const uint8_t *buf, size_t len) {
#if defined(__arm64__) || defined(__aarch64__)
    /* Apple Silicon DCPAVServiceProxy DP/USB-C AUX requires 2 write cycles to commit DDC/CI frames. */
    bool ok = false;
    for (int cycle = 0; cycle < 2; cycle++) {
        if (cycle > 0) usleep(10000);
        if (IOAVServiceWriteI2C(h, DDC_CHIP_ADDR, DDC_DATA_ADDR, (void *)buf, (uint32_t)len) == kIOReturnSuccess) {
            ok = true;
        }
    }
    return ok;
#else
    uint8_t packet[40];
    if (len + 1 > sizeof(packet)) return false;
    packet[0] = DDC_DATA_ADDR;
    memcpy(packet + 1, buf, len);
    IOI2CRequest req;
    memset(&req, 0, sizeof(req));
    req.sendTransactionType = kIOI2CSimpleTransactionType;
    req.replyTransactionType = kIOI2CNoTransactionType;
    req.sendAddress = (DDC_CHIP_ADDR << 1);
    req.sendBytes = (uint32_t)(len + 1);
    req.sendBuffer = (vm_address_t)packet;
    IOReturn r = IOI2CSendRequest(h->connect, kNilOptions, &req);
    return (r == kIOReturnSuccess && req.result == kIOReturnSuccess);
#endif
}

static bool hw_i2c_read(DdcHandle h, uint8_t *buf, size_t len) {
#if defined(__arm64__) || defined(__aarch64__)
    return IOAVServiceReadI2C(h, DDC_CHIP_ADDR, 0x00, buf, (uint32_t)len) == kIOReturnSuccess;
#else
    IOI2CRequest req;
    memset(&req, 0, sizeof(req));
    req.sendTransactionType = kIOI2CNoTransactionType;
    req.replyTransactionType = kIOI2CDDCciReplyTransactionType;
    req.replyAddress = (DDC_CHIP_ADDR << 1) | 1;
    req.replyBytes = (uint32_t)len;
    req.replyBuffer = (vm_address_t)buf;
    IOReturn r = IOI2CSendRequest(h->connect, kNilOptions, &req);
    return (r == kIOReturnSuccess && req.result == kIOReturnSuccess);
#endif
}

static bool verify_ddc_reply_checksum(const uint8_t *pkt, size_t pkt_len) {
    if (!pkt || pkt_len < 4 || pkt[0] != 0x6E) return false;
    size_t len = (size_t)(pkt[1] & 0x7F);
    if (len == 0 || pkt_len < 3 + len) return false;
    uint8_t chk = 0x50;
    for (size_t i = 0; i < 2 + len; i++) {
        chk ^= pkt[i];
    }
    return chk == pkt[2 + len];
}

static int ddc_read_vcp(DdcHandle av, uint8_t vcp, uint16_t *cur, uint16_t *maxv, uint8_t *vtype, int retries) {
    for (int attempt = 0; attempt < retries; attempt++) {
        uint8_t send[4];
        send[0] = 0x82;
        send[1] = 0x01;
        send[2] = vcp;
        send[3] = 0x6E ^ 0x51 ^ send[0] ^ send[1] ^ send[2];
        if (!hw_i2c_write(av, send, sizeof(send))) {
            usleep(35000);
            continue;
        }
        usleep(40000);
        uint8_t recv[12] = {0};
        if (!hw_i2c_read(av, recv, sizeof(recv))) {
            usleep(35000);
            continue;
        }
        if (!verify_ddc_reply_checksum(recv, sizeof(recv))) {
            usleep(35000);
            continue;
        }
        if (recv[2] == 0x02 && recv[3] == 0x00 && recv[4] == vcp) {
            if (vtype) *vtype = recv[5];
            if (maxv) *maxv = ((uint16_t)recv[6] << 8) | recv[7];
            if (cur) *cur = ((uint16_t)recv[8] << 8) | recv[9];
            return 0;
        }
        if (recv[2] == 0x02 && recv[3] == 0x01 && recv[4] == vcp) {
            return 1;
        }
        usleep(35000);
    }
    return -1;
}

static int ddc_write_vcp(DdcHandle av, uint8_t vcp, uint16_t val, int retries) {
    if (vcp == 0x04 || vcp == 0x05 || vcp == 0x06 || vcp == 0x08 || vcp == 0x0A || vcp == 0xB0) {
        return -1;
    }
    uint8_t send[6];
    send[0] = 0x84;
    send[1] = 0x03;
    send[2] = vcp;
    send[3] = (val >> 8) & 0xFF;
    send[4] = val & 0xFF;
    send[5] = 0x6E ^ 0x51 ^ send[0] ^ send[1] ^ send[2] ^ send[3] ^ send[4];

    for (int attempt = 0; attempt < retries; attempt++) {
        if (hw_i2c_write(av, send, sizeof(send))) {
            usleep(55000);
            return 0;
        }
        usleep(45000);
    }
    return -1;
}

static int ddc_read_caps(DdcHandle av, char *buf, size_t buf_size) {
    if (!buf || buf_size == 0) return 0;
    size_t total = 0;
    uint16_t offset = 0;
    for (int iter = 0; iter < 128 && total < buf_size - 1; iter++) {
        int status = 0;
        for (int retry = 0; retry < 3; retry++) {
            uint8_t send[5];
            send[0] = 0x83;
            send[1] = 0xF3;
            send[2] = (offset >> 8) & 0xFF;
            send[3] = offset & 0xFF;
            send[4] = 0x6E ^ 0x51 ^ send[0] ^ send[1] ^ send[2] ^ send[3];
            if (!hw_i2c_write(av, send, sizeof(send))) {
                usleep(40000);
                continue;
            }
            usleep(50000);
            uint8_t recv[40] = {0};
            if (!hw_i2c_read(av, recv, sizeof(recv))) {
                usleep(40000);
                continue;
            }
            if (!verify_ddc_reply_checksum(recv, sizeof(recv)) || recv[2] != 0xE3) {
                usleep(40000);
                continue;
            }
            uint16_t roff = ((uint16_t)recv[3] << 8) | recv[4];
            if (roff != offset) {
                usleep(40000);
                continue;
            }
            int len = recv[1] & 0x7F;
            int data_len = len - 3;
            if (data_len <= 0) {
                status = 2;
                break;
            }
            if (data_len > (int)(sizeof(recv) - 6)) {
                data_len = (int)(sizeof(recv) - 6);
            }
            if (total + (size_t)data_len >= buf_size - 1) {
                data_len = (int)(buf_size - 1 - total);
            }
            if (data_len <= 0) {
                status = 2;
                break;
            }
            memcpy(buf + total, recv + 5, (size_t)data_len);
            total += (size_t)data_len;
            offset += (uint16_t)data_len;
            status = 1;
            break;
        }
        if (status != 1) break;
    }
    buf[total] = '\0';
    return (int)total;
}

typedef struct {
    bool valid;
    uint16_t cur;
    uint16_t maxv;
    uint8_t vtype;
} CachedVcp60;

static bool has_awake_external_display(void) {
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) != kCGErrorSuccess) return true;
    for (uint32_t i = 0; i < dcount; i++) {
        if (CGDisplayIsBuiltin(displays[i])) continue;
        uint32_t v = CGDisplayVendorNumber(displays[i]);
        if (v == 0 || v == 0x756e6b6e) continue;
        if (!CGDisplayIsAsleep(displays[i])) return true;
    }
    return false;
}

static DdcHandle open_target_service(
    AvEndpoint *eps,
    int count,
    int requested_idx,
    int *resolved_idx,
    bool allow_blind_fallback,
    int max_rounds,
    CachedVcp60 *cached60,
    bool *used_cache
) {
    if (cached60) cached60->valid = false;
    if (used_cache) *used_cache = false;

    if (g_cached_ddc.valid && g_cached_ddc.handle && g_cached_ddc.registry_id != 0) {
        for (int i = 0; i < count; i++) {
            if (eps[i].registry_id == g_cached_ddc.registry_id) {
                if (requested_idx < 0 || requested_idx == i) {
                    g_cached_ddc.service_index = i;
                    if (resolved_idx) *resolved_idx = i;
                    if (used_cache) *used_cache = true;
                    return g_cached_ddc.handle;
                }
            }
        }
        invalidate_cached_ddc();
    }

    if (requested_idx >= 0) {
        if (requested_idx >= count) return NULL;
        DdcHandle av = open_ddc_handle(eps[requested_idx].service);
        if (av) {
            if (resolved_idx) *resolved_idx = requested_idx;
            cache_ddc_handle(requested_idx, eps[requested_idx].registry_id, av);
        }
        return av;
    }
    bool awake_ext = has_awake_external_display();
    int probe_retries = awake_ext ? 2 : 1;
    if (!awake_ext && max_rounds > 1) max_rounds = 1;
    if (max_rounds < 1) max_rounds = 1;
    for (int round = 0; round < max_rounds; round++) {
        for (int i = 0; i < count; i++) {
            if (strcmp(eps[i].location, "External") != 0) continue;
            DdcHandle av = open_ddc_handle(eps[i].service);
            if (!av) continue;
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            if (ddc_read_vcp(av, 0x60, &cur, &maxv, &vtype, probe_retries) == 0 && cur > 0) {
                if (resolved_idx) *resolved_idx = i;
                if (cached60) {
                    cached60->valid = true;
                    cached60->cur = cur;
                    cached60->maxv = maxv;
                    cached60->vtype = vtype;
                }
                cache_ddc_handle(i, eps[i].registry_id, av);
                return av;
            }
            if (ddc_read_vcp(av, 0x10, &cur, &maxv, NULL, probe_retries) == 0 ||
                ddc_read_vcp(av, 0xDF, &cur, &maxv, NULL, probe_retries) == 0) {
                if (resolved_idx) *resolved_idx = i;
                cache_ddc_handle(i, eps[i].registry_id, av);
                return av;
            }
            close_ddc_handle(av);
        }
        if (round + 1 < max_rounds) usleep(250000);
    }
    if (!allow_blind_fallback) return NULL;
    for (int i = 0; i < count; i++) {
        if (strcmp(eps[i].location, "External") != 0) continue;
        DdcHandle av = open_ddc_handle(eps[i].service);
        if (av) {
            if (resolved_idx) *resolved_idx = i;
            return av;
        }
    }
    return NULL;
}

static bool has_flag(int argc, const char * const *argv, int start_idx, const char *flag) {
    for (int i = start_idx; i < argc; i++) {
        if (strcmp(argv[i], flag) == 0) return true;
    }
    return false;
}

static bool parse_u16_strict(const char *s, uint16_t *out) {
    if (!s || !s[0] || !out) return false;
    while (*s == ' ' || *s == '\t') s++;
    if (!*s || *s == '-' || *s == '+') return false;
    int base = 10;
    if (s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) {
        base = 16;
        s += 2;
        if (!*s) return false;
    }
    errno = 0;
    char *end = NULL;
    unsigned long v = strtoul(s, &end, base);
    if (errno != 0 || end == s) return false;
    while (*end == ' ' || *end == '\t') end++;
    if (*end != '\0' || v > 0xFFFFUL) return false;
    *out = (uint16_t)v;
    return true;
}

static bool parse_int_strict(const char *s, int *out) {
    if (!s || !s[0] || !out) return false;
    while (*s == ' ' || *s == '\t') s++;
    if (!*s) return false;
    errno = 0;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (errno != 0 || end == s) return false;
    while (*end == ' ' || *end == '\t') end++;
    if (*end != '\0' || v < INT_MIN || v > INT_MAX) return false;
    *out = (int)v;
    return true;
}

static bool parse_bool_arg(const char *s, bool *out) {
    if (!s || !out) return false;
    if (strcmp(s, "1") == 0 || strcmp(s, "true") == 0) {
        *out = true;
        return true;
    }
    if (strcmp(s, "0") == 0 || strcmp(s, "false") == 0) {
        *out = false;
        return true;
    }
    return false;
}

static int parse_int_flag(int argc, const char * const *argv, int start_idx, const char *flag, int fallback, bool *present_invalid) {
    if (present_invalid) *present_invalid = false;
    for (int i = start_idx; i < argc; i++) {
        if (strcmp(argv[i], flag) == 0) {
            if (i + 1 >= argc) {
                if (present_invalid) *present_invalid = true;
                return fallback;
            }
            int v = fallback;
            if (!parse_int_strict(argv[i + 1], &v)) {
                if (present_invalid) *present_invalid = true;
                return fallback;
            }
            return v;
        }
    }
    return fallback;
}

static const char *parse_str_flag(int argc, const char * const *argv, int start_idx, const char *flag) {
    for (int i = start_idx; i + 1 < argc; i++) {
        if (strcmp(argv[i], flag) == 0) return argv[i + 1];
    }
    return NULL;
}

static bool get_audio_device_name(AudioDeviceID dev_id, char *buf, size_t buf_size) {
    buf[0] = '\0';
    CFStringRef name = NULL;
    UInt32 size = sizeof(name);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyDeviceNameCFString,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(dev_id, &addr, 0, NULL, &size, &name) != noErr || !name) {
        return false;
    }
    bool ok = CFStringGetCString(name, buf, (CFIndex)buf_size, kCFStringEncodingUTF8);
    CFRelease(name);
    return ok && buf[0] != '\0';
}

static bool audio_device_has_streams(AudioDeviceID dev_id, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyStreams,
        scope,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(dev_id, &addr, 0, NULL, &size) != noErr) {
        return false;
    }
    return size > 0;
}

static AudioDeviceID get_default_audio_output(void) {
    AudioDeviceID dev_id = kAudioObjectUnknown;
    UInt32 size = sizeof(dev_id);
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &dev_id) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev_id;
}

static bool str_contains_ci(const char *haystack, const char *needle) {
    if (!haystack || !needle || !needle[0]) return false;
    size_t nlen = strlen(needle);
    for (const char *p = haystack; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i]) {
            char a = p[i];
            char b = needle[i];
            if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
            if (b >= 'A' && b <= 'Z') b = (char)(b - 'A' + 'a');
            if (a != b) break;
            i++;
        }
        if (i == nlen) return true;
    }
    return false;
}

static bool str_equals_ci(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b) {
        char ca = *a++, cb = *b++;
        if (ca >= 'A' && ca <= 'Z') ca = (char)(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = (char)(cb - 'A' + 'a');
        if (ca != cb) return false;
    }
    return *a == '\0' && *b == '\0';
}

static int handle_audio_cmds(int argc, const char * const *argv, JsonOut *j) {
    const char *cmd = argv[0];
    AudioObjectPropertyAddress devs_addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 data_size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &devs_addr, 0, NULL, &data_size) != noErr || data_size == 0) {
        jputs(j, "{\"ok\":false,\"error\":\"coreaudio_list_failed\"}");
        return 1;
    }
    UInt32 dev_count = data_size / sizeof(AudioDeviceID);
    AudioDeviceID *dev_ids = (AudioDeviceID *)calloc(dev_count, sizeof(AudioDeviceID));
    if (!dev_ids) {
        jputs(j, "{\"ok\":false,\"error\":\"oom\"}");
        return 1;
    }
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &devs_addr, 0, NULL, &data_size, dev_ids) != noErr) {
        free(dev_ids);
        jputs(j, "{\"ok\":false,\"error\":\"coreaudio_read_failed\"}");
        return 1;
    }
    dev_count = data_size / sizeof(AudioDeviceID);

    AudioDeviceID cur_default = get_default_audio_output();
    char default_name[256] = "";
    if (cur_default != kAudioObjectUnknown) {
        get_audio_device_name(cur_default, default_name, sizeof(default_name));
    }

    if (strcmp(cmd, "audio-devices") == 0) {
        jputs(j, "{\"ok\":true,\"defaultOutput\":");
        jesc(j, default_name);
        jputs(j, ",\"outputs\":[");
        int out_idx = 0;
        for (UInt32 i = 0; i < dev_count; i++) {
            if (!audio_device_has_streams(dev_ids[i], kAudioDevicePropertyScopeOutput)) continue;
            char name[256];
            if (!get_audio_device_name(dev_ids[i], name, sizeof(name))) continue;
            if (out_idx++ > 0) jputs(j, ",");
            jesc(j, name);
        }
        jputs(j, "],\"inputs\":[");
        int in_idx = 0;
        for (UInt32 i = 0; i < dev_count; i++) {
            if (!audio_device_has_streams(dev_ids[i], kAudioDevicePropertyScopeInput)) continue;
            char name[256];
            if (!get_audio_device_name(dev_ids[i], name, sizeof(name))) continue;
            if (in_idx++ > 0) jputs(j, ",");
            jesc(j, name);
        }
        jputs(j, "]}");
        free(dev_ids);
        return 0;
    }

    if (argc < 2 || !argv[1][0]) {
        free(dev_ids);
        jputs(j, "{\"ok\":false,\"error\":\"missing_device_name\"}");
        return 2;
    }
    const char *query = argv[1];
    AudioDeviceID exact_id = kAudioObjectUnknown;
    AudioDeviceID sub_id = kAudioObjectUnknown;
    char exact_name[256] = "";
    char sub_name[256] = "";
    for (UInt32 i = 0; i < dev_count; i++) {
        if (!audio_device_has_streams(dev_ids[i], kAudioDevicePropertyScopeOutput)) continue;
        char name[256];
        if (!get_audio_device_name(dev_ids[i], name, sizeof(name))) continue;
        if (exact_id == kAudioObjectUnknown && str_equals_ci(name, query)) {
            exact_id = dev_ids[i];
            snprintf(exact_name, sizeof(exact_name), "%s", name);
        } else if (sub_id == kAudioObjectUnknown && str_contains_ci(name, query)) {
            sub_id = dev_ids[i];
            snprintf(sub_name, sizeof(sub_name), "%s", name);
        }
    }
    AudioDeviceID target_id = (exact_id != kAudioObjectUnknown) ? exact_id : sub_id;
    const char *target_name = (exact_id != kAudioObjectUnknown) ? exact_name : sub_name;
    free(dev_ids);

    if (target_id == kAudioObjectUnknown) {
        jputs(j, "{\"ok\":false,\"error\":\"audio_device_not_found\",\"query\":");
        jesc(j, query);
        jputs(j, "}");
        return 1;
    }

    AudioObjectPropertyAddress set_out = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st1 = AudioObjectSetPropertyData(
        kAudioObjectSystemObject, &set_out, 0, NULL, sizeof(target_id), &target_id
    );
    AudioObjectPropertyAddress set_sys = {
        kAudioHardwarePropertyDefaultSystemOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectSetPropertyData(
        kAudioObjectSystemObject, &set_sys, 0, NULL, sizeof(target_id), &target_id
    );
    if (st1 != noErr) {
        jprintf(j, "{\"ok\":false,\"error\":\"coreaudio_set_failed\",\"status\":%d}", (int)st1);
        return 1;
    }
    jputs(j, "{\"ok\":true,\"previous\":");
    jesc(j, default_name);
    jputs(j, ",\"selected\":");
    jesc(j, target_name);
    jputs(j, "}");
    return 0;
}

static int match_endpoint_for_display(
    const AvEndpoint *eps,
    int ep_count,
    bool *claimed,
    uint32_t vendor,
    uint32_t model,
    uint32_t serial
) {
    /* Pass 0: exact vendor + model + serial match via IOMobileFramebufferShim parent correlation */
    for (int i = 0; i < ep_count; i++) {
        if (claimed[i] || strcmp(eps[i].location, "External") != 0 || !eps[i].has_display_attrs) continue;
        if ((eps[i].vendor_id & 0xFFFF) == (vendor & 0xFFFF) &&
            (eps[i].product_id & 0xFFFF) == (model & 0xFFFF) &&
            serial != 0 && eps[i].serial_num == serial) {
            claimed[i] = true;
            return i;
        }
    }
    /* Pass 1: vendor + model match */
    for (int i = 0; i < ep_count; i++) {
        if (claimed[i] || strcmp(eps[i].location, "External") != 0 || !eps[i].has_display_attrs) continue;
        if ((eps[i].vendor_id & 0xFFFF) == (vendor & 0xFFFF) &&
            (eps[i].product_id & 0xFFFF) == (model & 0xFFFF)) {
            claimed[i] = true;
            return i;
        }
    }
    /* Pass 2: unclaimed External endpoint fallback */
    for (int i = 0; i < ep_count; i++) {
        if (claimed[i] || strcmp(eps[i].location, "External") != 0) continue;
        claimed[i] = true;
        return i;
    }
    return -1;
}

static int handle_displays_cmd(int argc, const char * const *argv, JsonOut *j) {
    bool skip_ddc_probe = has_flag(argc, argv, 1, "--no-ddc-probe") || has_flag(argc, argv, 1, "--fast");
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) != kCGErrorSuccess) {
        jputs(j, "{\"ok\":false,\"error\":\"cg_list_failed\"}");
        return 1;
    }

    AvEndpoint eps[MAX_SERVICES];
    int ep_count = enumerate_endpoints(eps, MAX_SERVICES);
    bool ep_claimed[MAX_SERVICES] = {false};
    FbDisplayMeta fbs[MAX_SERVICES];
    int fb_count = enumerate_fb_display_meta(fbs, MAX_SERVICES);

    jputs(j, "{\"ok\":true,\"displays\":[");
    bool first = true;
    unsigned out_index = 0;
    for (uint32_t i = 0; i < dcount; i++) {
        CGDirectDisplayID did = displays[i];
        uint32_t vendor = CGDisplayVendorNumber(did);
        if (vendor == 0x756e6b6e) continue;
        bool builtin = CGDisplayIsBuiltin(did) != 0;
        bool is_main = CGDisplayIsMain(did) != 0;
        bool asleep = CGDisplayIsAsleep(did) != 0;
        bool mirrored = CGDisplayMirrorsDisplay(did) != kCGNullDirectDisplay;
        uint32_t model = CGDisplayModelNumber(did);
        uint32_t serial = CGDisplaySerialNumber(did);
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(did);
        size_t pw = mode ? CGDisplayModeGetPixelWidth(mode) : CGDisplayPixelsWide(did);
        size_t ph = mode ? CGDisplayModeGetPixelHeight(mode) : CGDisplayPixelsHigh(did);
        double hz = mode ? CGDisplayModeGetRefreshRate(mode) : 0.0;
        if (mode) CGDisplayModeRelease(mode);

        char pnp[4] = "";
        decode_pnp_u32(vendor, pnp);
        bool edid_missing = (!builtin && vendor == 0);
        int svc_idx = -1;
        bool ddc_probed = false;
        bool ddc_supported = false;
        /* Never probe IOAVService I2C when vendor == 0 (Zero-EDID fallback): concurrent DP AUX traffic corrupts EDID recovery */
        if (!builtin && !mirrored && !edid_missing) {
            svc_idx = match_endpoint_for_display(eps, ep_count, ep_claimed, vendor, model, serial);
            if (svc_idx >= 0 && !skip_ddc_probe) {
                ddc_probed = true;
                DdcHandle av = open_ddc_handle(eps[svc_idx].service);
                if (av) {
                    uint16_t cur = 0, maxv = 0;
                    if (ddc_read_vcp(av, 0x10, &cur, &maxv, NULL, 1) == 0 ||
                        ddc_read_vcp(av, 0x60, &cur, &maxv, NULL, 1) == 0) {
                        ddc_supported = true;
                    }
                    close_ddc_handle(av);
                }
            }
        }

        if (!first) jputs(j, ",");
        first = false;
        char id_str[48];
        snprintf(id_str, sizeof(id_str), "cg-%u", (unsigned)did);
        char name_buf[64];
        if (builtin) {
            snprintf(name_buf, sizeof(name_buf), "Built-in Display");
        } else if (svc_idx >= 0 && eps[svc_idx].product_name[0]) {
            snprintf(name_buf, sizeof(name_buf), "%s", eps[svc_idx].product_name);
        } else if (lookup_fb_product_name(fbs, fb_count, vendor, model, serial, name_buf, sizeof(name_buf))) {
            /* populated from IOMobileFramebuffer ProductAttributes */
        } else if (pnp[0]) {
            snprintf(name_buf, sizeof(name_buf), "%s %04X", pnp, (unsigned)(model & 0xFFFF));
        } else {
            snprintf(name_buf, sizeof(name_buf), "External Display %u", out_index + 1);
        }

        const char *ddc_supported_json = (svc_idx >= 0 && !ddc_probed)
            ? "null"
            : (ddc_supported ? "true" : "false");
        const char *transport_str = (svc_idx >= 0 && !ddc_probed)
            ? "ddc-unprobed"
            : (ddc_supported ? "ddc-native" : "software-gamma");

        jputs(j, "{\"id\":");
        jesc(j, id_str);
        jprintf(j, ",\"index\":%u", out_index++);
        if (svc_idx >= 0) {
            jprintf(j, ",\"serviceIndex\":%d", svc_idx);
        } else {
            jputs(j, ",\"serviceIndex\":null");
        }
        jputs(j, ",\"name\":");
        jesc(j, name_buf);
        jprintf(j, ",\"vendorHex\":\"0x%04X\",\"modelHex\":\"0x%04X\",\"edidPnp\":",
                (unsigned)(vendor & 0xFFFF), (unsigned)(model & 0xFFFF));
        jesc(j, pnp[0] ? pnp : "");
        jprintf(j, ",\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":", pw, ph);
        jrefresh_hz(j, hz);
        jputs(j, ",\"aspectRatio\":");
        jesc(j, derive_aspect_ratio(pw, ph));
        jprintf(j, ",\"builtin\":%s,\"isMain\":%s,\"asleep\":%s,\"mirrored\":%s,\"edidMissing\":%s,\"ddcProbed\":%s,\"ddcSupported\":%s,\"transport\":",
                builtin ? "true" : "false",
                is_main ? "true" : "false",
                asleep ? "true" : "false",
                mirrored ? "true" : "false",
                edid_missing ? "true" : "false",
                ddc_probed ? "true" : "false",
                ddc_supported_json);
        jesc(j, transport_str);
        jputs(j, "}");
    }
    jputs(j, "]}");
    release_endpoints(eps, ep_count);
    return 0;
}

static int handle_display_cmd(JsonOut *j) {
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) != kCGErrorSuccess) {
        jputs(j, "{\"ok\":false,\"error\":\"cg_list_failed\"}");
        return 1;
    }
    CGDirectDisplayID external[16];
    uint32_t ext_count = 0;
    bool has_zero_vendor_fallback = false;
    bool fb_asleep = false;
    size_t fb_pw = 0, fb_ph = 0;
    double fb_hz = 0.0;
    for (uint32_t i = 0; i < dcount; i++) {
        uint32_t v = CGDisplayVendorNumber(displays[i]);
        if (CGDisplayIsBuiltin(displays[i])) continue;
        if (v != 0 && v != 0x756e6b6e) {
            external[ext_count++] = displays[i];
        } else if (v == 0 && !has_zero_vendor_fallback) {
            has_zero_vendor_fallback = true;
            fb_asleep = CGDisplayIsAsleep(displays[i]) != 0;
            CGDisplayModeRef fmode = CGDisplayCopyDisplayMode(displays[i]);
            fb_pw = fmode ? CGDisplayModeGetPixelWidth(fmode) : CGDisplayPixelsWide(displays[i]);
            fb_ph = fmode ? CGDisplayModeGetPixelHeight(fmode) : CGDisplayPixelsHigh(displays[i]);
            fb_hz = fmode ? CGDisplayModeGetRefreshRate(fmode) : 0.0;
            if (fmode) CGDisplayModeRelease(fmode);
        }
    }
    if (ext_count == 0) {
        if (has_zero_vendor_fallback && !fb_asleep) {
            jprintf(
                j,
                "{\"ok\":true,\"name\":\"External Display\",\"asleep\":false,\"physicalCount\":0,\"edidMissing\":true,\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":",
                fb_pw,
                fb_ph
            );
            jrefresh_hz(j, fb_hz);
            jputs(j, ",\"mirrored\":false,\"ghostExtendedRisk\":false}");
            return 0;
        }
        jputs(j, "{\"ok\":true,\"asleep\":true,\"physicalCount\":0,\"edidMissing\":false,\"mirrored\":false,\"ghostExtendedRisk\":false}");
        return 0;
    }
    CGDirectDisplayID primary = 0;
    for (uint32_t i = 0; i < ext_count; i++) {
        if (CGDisplayIsMain(external[i])) {
            primary = external[i];
            break;
        }
    }
    if (primary == 0) primary = external[0];
    uint32_t vendor = CGDisplayVendorNumber(primary);
    uint32_t model = CGDisplayModelNumber(primary);
    int same_count = 0;
    bool mirrored = false;
    for (uint32_t i = 0; i < ext_count; i++) {
        if (CGDisplayVendorNumber(external[i]) == vendor && CGDisplayModelNumber(external[i]) == model) {
            same_count++;
            if (CGDisplayMirrorsDisplay(external[i]) != kCGNullDirectDisplay) {
                mirrored = true;
            }
        }
    }
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(primary);
    size_t pw = mode ? CGDisplayModeGetPixelWidth(mode) : CGDisplayPixelsWide(primary);
    size_t ph = mode ? CGDisplayModeGetPixelHeight(mode) : CGDisplayPixelsHigh(primary);
    double hz = mode ? CGDisplayModeGetRefreshRate(mode) : 0.0;
    if (mode) CGDisplayModeRelease(mode);
    bool asleep = CGDisplayIsAsleep(primary) != 0;
    bool ghost_risk = !asleep && (same_count >= 2 && !mirrored);
    char pnp[4] = "";
    decode_pnp_u32(vendor, pnp);
    FbDisplayMeta fbs[MAX_SERVICES];
    int fb_count = enumerate_fb_display_meta(fbs, MAX_SERVICES);
    uint32_t serial = CGDisplaySerialNumber(primary);
    char name_buf[64];
    if (lookup_fb_product_name(fbs, fb_count, vendor, model, serial, name_buf, sizeof(name_buf))) {
        /* populated from IOMobileFramebuffer ProductAttributes */
    } else if (pnp[0]) {
        snprintf(name_buf, sizeof(name_buf), "%s %04X", pnp, (unsigned)(model & 0xFFFF));
    } else {
        snprintf(name_buf, sizeof(name_buf), "External Display");
    }
    jputs(j, "{\"ok\":true,\"name\":");
    jesc(j, name_buf);
    jprintf(j, ",\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":", pw, ph);
    jrefresh_hz(j, hz);
    jprintf(
        j,
        ",\"asleep\":%s,\"physicalCount\":%d,\"edidMissing\":false,\"mirrored\":%s,\"ghostExtendedRisk\":%s,\"vendorHex\":\"0x%04X\",\"modelHex\":\"0x%04X\",\"edidPnp\":",
        asleep ? "true" : "false",
        same_count,
        mirrored ? "true" : "false",
        ghost_risk ? "true" : "false",
        (unsigned)(vendor & 0xFFFF),
        (unsigned)(model & 0xFFFF)
    );
    jesc(j, pnp[0] ? pnp : "");
    jputs(j, "}");
    return 0;
}

static int handle_mirror_cmd(JsonOut *j) {
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) != kCGErrorSuccess) {
        jputs(j, "{\"ok\":false,\"error\":\"cg_list_failed\"}");
        return 1;
    }

    CGDirectDisplayID dup_group[8];
    int dup_count = 0;
    CGDirectDisplayID primary = 0;

    for (uint32_t i = 0; i < dcount && dup_count == 0; i++) {
        uint32_t vi = CGDisplayVendorNumber(displays[i]);
        uint32_t mi = CGDisplayModelNumber(displays[i]);
        if (CGDisplayIsBuiltin(displays[i]) || vi == 0 || vi == 0x756e6b6e) continue;
        int matches = 0;
        for (uint32_t k = i; k < dcount; k++) {
            if (CGDisplayVendorNumber(displays[k]) == vi && CGDisplayModelNumber(displays[k]) == mi) {
                matches++;
            }
        }
        if (matches >= 2) {
            for (uint32_t k = 0; k < dcount && dup_count < 8; k++) {
                if (CGDisplayVendorNumber(displays[k]) == vi && CGDisplayModelNumber(displays[k]) == mi) {
                    dup_group[dup_count++] = displays[k];
                    if (CGDisplayIsMain(displays[k])) primary = displays[k];
                }
            }
        }
    }

    if (dup_count < 2) {
        jprintf(j, "{\"ok\":true,\"mirrored\":false,\"reason\":\"single_panel\",\"panelCount\":%d}", dup_count);
        return 0;
    }
    if (primary == 0) primary = dup_group[0];
    CGDisplayConfigRef cfg = NULL;
    if (CGBeginDisplayConfiguration(&cfg) != kCGErrorSuccess) {
        jputs(j, "{\"ok\":false,\"error\":\"cg_begin_failed\"}");
        return 1;
    }
    int mirrored_count = 0;
    for (int i = 0; i < dup_count; i++) {
        if (dup_group[i] == primary) continue;
        if (CGDisplayMirrorsDisplay(dup_group[i]) != primary) {
            CGConfigureDisplayMirrorOfDisplay(cfg, dup_group[i], primary);
            mirrored_count++;
        }
    }
    /* CGCompleteDisplayConfiguration invalidates cfg on return even on error; do NOT call CGCancelDisplayConfiguration. */
    CGError err = CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
    if (err != kCGErrorSuccess) {
        jprintf(j, "{\"ok\":false,\"error\":\"cg_complete_failed\",\"code\":%d}", (int)err);
        return 1;
    }
    jprintf(j, "{\"ok\":true,\"primary\":%u,\"mirroredCount\":%d,\"panelCount\":%d}",
            (unsigned)primary, mirrored_count, dup_count);
    return 0;
}

static bool resolve_gamma_target(const char *display_id_str, CGDirectDisplayID *out_target) {
    if (!display_id_str || !display_id_str[0]) {
        *out_target = CGMainDisplayID();
        return true;
    }
    if (strncmp(display_id_str, "cg-", 3) != 0) {
        return false;
    }
    errno = 0;
    char *end = NULL;
    unsigned long parsed = strtoul(display_id_str + 3, &end, 10);
    if (errno != 0 || end == display_id_str + 3 || *end != '\0' || parsed == 0 || parsed > UINT32_MAX) {
        return false;
    }
    CGDirectDisplayID wanted = (CGDirectDisplayID)parsed;
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) == kCGErrorSuccess) {
        for (uint32_t i = 0; i < dcount; i++) {
            if (displays[i] == wanted) {
                *out_target = wanted;
                return true;
            }
        }
    }
    return false;
}

static double clamp_unit_ratio(double val) {
    if (!isfinite(val)) return 1.0;
    if (val < 0.05) return 0.05;
    if (val > 1.0) return 1.0;
    return val;
}

static void compute_white_point_ratios(
    CGGammaValue rmax,
    CGGammaValue gmax,
    CGGammaValue bmax,
    double *out_r,
    double *out_g,
    double *out_b
) {
    double r = isfinite((double)rmax) ? (double)rmax : 0.0;
    double g = isfinite((double)gmax) ? (double)gmax : 0.0;
    double b = isfinite((double)bmax) ? (double)bmax : 0.0;
    double peak = r;
    if (g > peak) peak = g;
    if (b > peak) peak = b;
    if (!isfinite(peak) || peak <= 0.01) {
        *out_r = 1.0;
        *out_g = 1.0;
        *out_b = 1.0;
        return;
    }
    *out_r = clamp_unit_ratio(r / peak);
    *out_g = clamp_unit_ratio(g / peak);
    *out_b = clamp_unit_ratio(b / peak);
}

static int read_live_gamma_pct(CGDirectDisplayID target) {
    CGGammaValue rmin = 0.0f, rmax = 0.0f, rgam = 0.0f;
    CGGammaValue gmin = 0.0f, gmax = 0.0f, ggam = 0.0f;
    CGGammaValue bmin = 0.0f, bmax = 0.0f, bgam = 0.0f;
    CGError err = CGGetDisplayTransferByFormula(
        target,
        &rmin, &rmax, &rgam,
        &gmin, &gmax, &ggam,
        &bmin, &bmax, &bgam
    );
    if (err == kCGErrorSuccess) {
        double r = isfinite((double)rmax) ? (double)rmax : 0.0;
        double g = isfinite((double)gmax) ? (double)gmax : 0.0;
        double b = isfinite((double)bmax) ? (double)bmax : 0.0;
        double peak = r;
        if (g > peak) peak = g;
        if (b > peak) peak = b;
        if (isfinite(peak) && peak > 0.01) {
            long long pct = llround(((peak - 0.15) / 0.85) * 100.0);
            if (pct < 0) pct = 0;
            if (pct > 100) pct = 100;
            return (int)pct;
        }
    }
    return recall_gamma(target);
}

static CGGammaValue sanitize_gamma_exp(CGGammaValue g) {
    return (isfinite(g) && g >= 0.2f && g <= 5.0f) ? g : 1.0f;
}

static int handle_gamma_cmd(int argc, const char * const *argv, JsonOut *j) {
    const char *cmd = argv[0];
    const char *did_str = parse_str_flag(argc, argv, 1, "--display");
    CGDirectDisplayID target = 0;
    if (!resolve_gamma_target(did_str, &target)) {
        jputs(j, "{\"ok\":false,\"error\":\"display_not_found\"}");
        return 1;
    }
    if (strcmp(cmd, "gamma-get") == 0) {
        int pct = read_live_gamma_pct(target);
        jprintf(j, "{\"ok\":true,\"displayId\":\"cg-%u\",\"brightness\":%d,\"transport\":\"software-gamma\"}",
                (unsigned)target, pct);
        return 0;
    }
    if (argc < 2) {
        jputs(j, "{\"ok\":false,\"error\":\"missing_brightness\"}");
        return 2;
    }
    int pct = 0;
    if (!parse_int_strict(argv[1], &pct)) {
        jputs(j, "{\"ok\":false,\"error\":\"invalid_brightness\"}");
        return 2;
    }
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;
    double scale = 0.15 + 0.85 * ((double)pct / 100.0);

    CGGammaValue rmin = 0.0f, rmax = 1.0f, rgam = 1.0f;
    CGGammaValue gmin = 0.0f, gmax = 1.0f, ggam = 1.0f;
    CGGammaValue bmin = 0.0f, bmax = 1.0f, bgam = 1.0f;
    double wr = 1.0, wg = 1.0, wb = 1.0;
    if (CGGetDisplayTransferByFormula(target, &rmin, &rmax, &rgam, &gmin, &gmax, &ggam, &bmin, &bmax, &bgam) == kCGErrorSuccess) {
        rgam = sanitize_gamma_exp(rgam);
        ggam = sanitize_gamma_exp(ggam);
        bgam = sanitize_gamma_exp(bgam);
        compute_white_point_ratios(rmax, gmax, bmax, &wr, &wg, &wb);
    } else {
        rgam = 1.0f;
        ggam = 1.0f;
        bgam = 1.0f;
    }

    CGError err = CGSetDisplayTransferByFormula(
        target,
        0.0f, (CGGammaValue)(scale * wr), rgam,
        0.0f, (CGGammaValue)(scale * wg), ggam,
        0.0f, (CGGammaValue)(scale * wb), bgam
    );
    if (err != kCGErrorSuccess) {
        jprintf(j, "{\"ok\":false,\"error\":\"cg_gamma_failed\",\"code\":%d}", (int)err);
        return 1;
    }
    remember_gamma(target, pct);
    jprintf(j, "{\"ok\":true,\"displayId\":\"cg-%u\",\"brightness\":%d,\"transport\":\"software-gamma\"}",
            (unsigned)target, pct);
    return 0;
}

static IOPMAssertionID g_last_wake_aid = 0;

static void release_last_wake_assertion(void) {
    if (g_last_wake_aid != 0) {
        IOPMAssertionRelease(g_last_wake_aid);
        g_last_wake_aid = 0;
    }
}

static IOReturn declare_fresh_wake_activity(CFStringRef reason, IOPMAssertionID *out_aid) {
    release_last_wake_assertion();
    IOPMAssertionID aid = 0;
    IOReturn st = IOPMAssertionDeclareUserActivity(reason, kIOPMUserActiveLocal, &aid);
    if (st == kIOReturnSuccess) {
        g_last_wake_aid = aid;
    }
    if (out_aid) *out_aid = aid;
    return st;
}

static int run_retrain_display_cmd(int argc, const char * const *argv, JsonOut *j) {
    bool bad_sleep = false;
    int sleep_ms = parse_int_flag(argc, argv, 1, "--sleep-ms", 2400, &bad_sleep);
    if (bad_sleep) {
        jputs(j, "{\"ok\":false,\"error\":\"invalid_sleep_ms\"}");
        return 2;
    }
    if (sleep_ms < 1000) sleep_ms = 1000;
    if (sleep_ms > 5000) sleep_ms = 5000;

    /* Release our own wake assertion first so pmset displaysleepnow drops DCP link power cleanly */
    release_last_wake_assertion();
    invalidate_cached_ddc();

    pid_t pid = 0;
    char *pmset_argv[] = { (char *)"/usr/bin/pmset", (char *)"displaysleepnow", NULL };
    int spawn_rc = posix_spawn(&pid, "/usr/bin/pmset", NULL, NULL, pmset_argv, environ);
    if (spawn_rc != 0) {
        jprintf(j, "{\"ok\":false,\"error\":\"pmset_spawn_failed\",\"code\":%d}", spawn_rc);
        return 1;
    }
    int status = 0;
    pid_t wrc = -1;
    do {
        wrc = waitpid(pid, &status, 0);
    } while (wrc < 0 && errno == EINTR);
    if (wrc < 0 || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        jprintf(j, "{\"ok\":false,\"error\":\"pmset_failed\",\"status\":%d}",
                WIFEXITED(status) ? WEXITSTATUS(status) : -1);
        return 1;
    }

    usleep((useconds_t)sleep_ms * 1000);

    IOPMAssertionID aid = 0;
    IOReturn wake_st = declare_fresh_wake_activity(CFSTR("PaneDeck display retrain"), &aid);
    if (wake_st != kIOReturnSuccess) {
        jprintf(j, "{\"ok\":false,\"error\":\"retrain_wake_failed\",\"code\":%d}", (int)wake_st);
        return 1;
    }
    jprintf(j, "{\"ok\":true,\"retrained\":true,\"sleepMs\":%d,\"assertionId\":%u}", sleep_ms, (unsigned)aid);
    return 0;
}

static int hid_to_macos_keycode(uint16_t hid) {
    static const int16_t map[256] = {
        /* 0x00..0x03 */ -1, -1, -1, -1,
        /* 0x04..0x1D a-z */ 0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6,
        /* 0x1E..0x27 1-0 */ 18, 19, 20, 21, 23, 22, 26, 28, 25, 29,
        /* 0x28..0x2F Enter,Esc,Bksp,Tab,Space,-,=,[ */ 36, 53, 51, 48, 49, 27, 24, 33,
        /* 0x30..0x39 ],\,nonus,;,'`,comma,.,/,Caps */ 30, 42, 42, 41, 39, 50, 43, 47, 44, 57,
        /* 0x3A..0x45 F1-F12 */ 122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111,
        /* 0x46..0x52 PrtSc,ScrLk,Pause,Ins,Home,PgUp,Del,End,PgDn,Right,Left,Down,Up */
        105, 107, 113, 114, 115, 116, 117, 119, 121, 124, 123, 125, 126,
        /* 0x53..0x63 NumLock, Kp/, Kp*, Kp-, Kp+, KpEnter, Kp1..Kp9, Kp0, Kp. */
        71, 75, 67, 78, 69, 76, 83, 84, 85, 86, 87, 88, 89, 91, 92, 82, 65,
        /* 0x64..0xDF */
        [0x64 ... 0xDF] = -1,
        /* 0xE0..0xE7 LCtrl,LShift,LAlt,LGui,RCtrl,RShift,RAlt,RGui */
        59, 56, 58, 55, 62, 60, 61, 54,
        /* 0xE8..0xFF */
        [0xE8 ... 0xFF] = -1
    };
    if (hid < 256) return (int)map[hid];
    return -1;
}

static size_t utf8_to_utf16(const char *src, UniChar *dst, size_t max_units) {
    size_t out = 0;
    const unsigned char *p = (const unsigned char *)src;
    while (*p && out < max_units) {
        uint32_t cp = 0;
        if (*p < 0x80) {
            cp = *p++;
        } else if ((*p & 0xE0) == 0xC0 && p[1]) {
            cp = ((uint32_t)(p[0] & 0x1F) << 6) | (uint32_t)(p[1] & 0x3F);
            p += 2;
        } else if ((*p & 0xF0) == 0xE0 && p[1] && p[2]) {
            cp = ((uint32_t)(p[0] & 0x0F) << 12) | ((uint32_t)(p[1] & 0x3F) << 6) | (uint32_t)(p[2] & 0x3F);
            p += 3;
        } else if ((*p & 0xF8) == 0xF0 && p[1] && p[2] && p[3]) {
            cp = ((uint32_t)(p[0] & 0x07) << 18) | ((uint32_t)(p[1] & 0x3F) << 12)
               | ((uint32_t)(p[2] & 0x3F) << 6) | (uint32_t)(p[3] & 0x3F);
            p += 4;
        } else {
            p++;
            continue;
        }
        if (cp <= 0xFFFF) {
            dst[out++] = (UniChar)cp;
        } else if (out + 1 < max_units) {
            cp -= 0x10000;
            dst[out++] = (UniChar)(0xD800 | (cp >> 10));
            dst[out++] = (UniChar)(0xDC00 | (cp & 0x3FF));
        }
    }
    return out;
}

static CGPoint current_cursor_point(void) {
    CGEventRef ev = CGEventCreate(NULL);
    CGPoint pt = ev ? CGEventGetLocation(ev) : CGPointMake(0, 0);
    if (ev) CFRelease(ev);
    return pt;
}

static uint8_t g_held_mouse_mask = 0;
static uint8_t g_held_mod_mask = 0;
static uint64_t g_last_click_ms = 0;
static int g_last_click_btn = 0;
static CGPoint g_last_click_pt = {0, 0};
static int64_t g_click_state = 0;
#define MAX_HELD_KEYCODES 32
static CGKeyCode g_held_keycodes[MAX_HELD_KEYCODES];
static size_t g_held_keycode_count = 0;

static void track_held_keycode(CGKeyCode vk, bool down) {
    if (down) {
        for (size_t i = 0; i < g_held_keycode_count; i++) {
            if (g_held_keycodes[i] == vk) return;
        }
        if (g_held_keycode_count < MAX_HELD_KEYCODES) {
            g_held_keycodes[g_held_keycode_count++] = vk;
        }
    } else {
        for (size_t i = 0; i < g_held_keycode_count; i++) {
            if (g_held_keycodes[i] == vk) {
                g_held_keycodes[i] = g_held_keycodes[--g_held_keycode_count];
                return;
            }
        }
    }
}

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static CGEventFlags mods_to_cg_flags(uint8_t mods) {
    CGEventFlags flags = 0;
    if (mods & 0x11) flags |= kCGEventFlagMaskControl;
    if (mods & 0x22) flags |= kCGEventFlagMaskShift;
    if (mods & 0x44) flags |= kCGEventFlagMaskAlternate;
    if (mods & 0x88) flags |= kCGEventFlagMaskCommand;
    return flags;
}

static CGDirectDisplayID resolve_input_display(const char *display_arg) {
    if (!display_arg || !display_arg[0]) return CGMainDisplayID();
    CGDirectDisplayID resolved = 0;
    if (resolve_gamma_target(display_arg, &resolved)) {
        return resolved;
    }
    int idx = 0;
    if (parse_int_strict(display_arg, &idx) && idx >= 0) {
        if (idx == 0) return CGMainDisplayID();
        CGDirectDisplayID displays[16];
        uint32_t dcount = 0;
        if (CGGetOnlineDisplayList(16, displays, &dcount) == kCGErrorSuccess && (uint32_t)idx < dcount) {
            return displays[idx];
        }
    }
    return CGMainDisplayID();
}

static int handle_lock_screen_cmd(JsonOut *j) {
    void *handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY);
    if (!handle) {
        jputs(j, "{\"ok\":false,\"error\":\"sac_lock_unavailable\"}");
        return 1;
    }
    void *sym = dlsym(handle, "SACLockScreenImmediate");
    if (!sym) {
        dlclose(handle);
        jputs(j, "{\"ok\":false,\"error\":\"sac_lock_unavailable\"}");
        return 1;
    }
    typedef void (*sac_lock_fn)(void);
    ((sac_lock_fn)sym)();
    dlclose(handle);
    jputs(j, "{\"ok\":true,\"via\":\"macos-sac-lock\"}");
    return 0;
}

static CGPoint clamp_point_to_rect(CGPoint pt, CGRect b) {
    double max_x = b.size.width > 1.0 ? (double)b.origin.x + (double)b.size.width - 1.0 : (double)b.origin.x;
    double max_y = b.size.height > 1.0 ? (double)b.origin.y + (double)b.size.height - 1.0 : (double)b.origin.y;
    double x = (double)pt.x;
    double y = (double)pt.y;
    if (x < (double)b.origin.x) x = (double)b.origin.x;
    if (x > max_x) x = max_x;
    if (y < (double)b.origin.y) y = (double)b.origin.y;
    if (y > max_y) y = max_y;
    return CGPointMake((CGFloat)x, (CGFloat)y);
}

static CGPoint clamp_point_to_online_displays(CGPoint pt) {
    CGDirectDisplayID displays[16];
    uint32_t dcount = 0;
    if (CGGetOnlineDisplayList(16, displays, &dcount) != kCGErrorSuccess || dcount == 0) {
        return clamp_point_to_rect(pt, CGDisplayBounds(CGMainDisplayID()));
    }
    CGPoint best = pt;
    double best_dist2 = -1.0;
    for (uint32_t i = 0; i < dcount; i++) {
        CGRect b = CGDisplayBounds(displays[i]);
        CGPoint cand = clamp_point_to_rect(pt, b);
        double dx = (double)cand.x - (double)pt.x;
        double dy = (double)cand.y - (double)pt.y;
        double dist2 = dx * dx + dy * dy;
        if (dist2 == 0.0) {
            return cand;
        }
        if (best_dist2 < 0.0 || dist2 < best_dist2) {
            best_dist2 = dist2;
            best = cand;
        }
    }
    return best;
}

static void select_mouse_move_event(CGEventType *out_ty, CGMouseButton *out_btn) {
    if (g_held_mouse_mask & 0x01) {
        *out_ty = kCGEventLeftMouseDragged;
        *out_btn = kCGMouseButtonLeft;
    } else if (g_held_mouse_mask & 0x04) {
        *out_ty = kCGEventRightMouseDragged;
        *out_btn = kCGMouseButtonRight;
    } else if (g_held_mouse_mask & 0x1A) {
        *out_ty = kCGEventOtherMouseDragged;
        *out_btn = kCGMouseButtonCenter;
    } else {
        *out_ty = kCGEventMouseMoved;
        *out_btn = kCGMouseButtonLeft;
    }
}

static int handle_input_cmd(int argc, const char * const *argv, JsonOut *j) {
    if (argc < 2) {
        jputs(j, "{\"ok\":false,\"error\":\"missing_input_subcommand\"}");
        return 1;
    }
    const char *sub = argv[1];
    if (strcmp(sub, "mouse-rel") == 0 && argc >= 4) {
        int dx = 0, dy = 0;
        if (!parse_int_strict(argv[2], &dx) || !parse_int_strict(argv[3], &dy)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_mouse_delta\"}");
            return 1;
        }
        CGPoint pt = current_cursor_point();
        pt.x += (CGFloat)dx;
        pt.y += (CGFloat)dy;
        pt = clamp_point_to_online_displays(pt);
        CGEventType move_ty = kCGEventMouseMoved;
        CGMouseButton move_btn = kCGMouseButtonLeft;
        select_mouse_move_event(&move_ty, &move_btn);
        CGEventRef ev = CGEventCreateMouseEvent(NULL, move_ty, pt, move_btn);
        if (ev) {
            CGEventSetFlags(ev, mods_to_cg_flags(g_held_mod_mask));
            CGEventSetIntegerValueField(ev, kCGMouseEventDeltaX, dx);
            CGEventSetIntegerValueField(ev, kCGMouseEventDeltaY, dy);
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"mouse-rel\"}");
        return 0;
    }
    if (strcmp(sub, "mouse-abs") == 0 && argc >= 4) {
        uint16_t ux = 0, uy = 0;
        if (!parse_u16_strict(argv[2], &ux) || !parse_u16_strict(argv[3], &uy)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_mouse_abs\"}");
            return 1;
        }
        double nx = (double)ux / 65535.0;
        double ny = (double)uy / 65535.0;
        CGDirectDisplayID target_disp = resolve_input_display(argc >= 5 ? argv[4] : NULL);
        CGRect bounds = CGDisplayBounds(target_disp);
        double max_x = bounds.size.width > 1.0 ? bounds.origin.x + bounds.size.width - 1.0 : bounds.origin.x;
        double max_y = bounds.size.height > 1.0 ? bounds.origin.y + bounds.size.height - 1.0 : bounds.origin.y;
        double px = bounds.origin.x + nx * (max_x - bounds.origin.x);
        double py = bounds.origin.y + ny * (max_y - bounds.origin.y);
        CGPoint pt = CGPointMake(px, py);
        CGEventType move_ty = kCGEventMouseMoved;
        CGMouseButton move_btn = kCGMouseButtonLeft;
        select_mouse_move_event(&move_ty, &move_btn);
        CGEventRef ev = CGEventCreateMouseEvent(NULL, move_ty, pt, move_btn);
        if (ev) {
            CGEventSetFlags(ev, mods_to_cg_flags(g_held_mod_mask));
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"mouse-abs\"}");
        return 0;
    }
    if (strcmp(sub, "wheel") == 0 && argc >= 4) {
        int dx = 0, dy = 0;
        if (!parse_int_strict(argv[2], &dx) || !parse_int_strict(argv[3], &dy)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_wheel_delta\"}");
            return 1;
        }
        if (dx < -2048) dx = -2048;
        if (dx > 2048) dx = 2048;
        if (dy < -2048) dy = -2048;
        if (dy > 2048) dy = 2048;
        /* Wire dx > 0 scrolls viewport RIGHT; macOS wheel2 > 0 scrolls LEFT, so negate dx. */
        CGEventRef ev = CGEventCreateScrollWheelEvent(
            NULL,
            kCGScrollEventUnitPixel,
            2,
            (int32_t)dy,
            (int32_t)(-dx)
        );
        if (ev) {
            CGEventSetFlags(ev, mods_to_cg_flags(g_held_mod_mask));
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"wheel\"}");
        return 0;
    }
    if (strcmp(sub, "mouse-btn") == 0 && argc >= 4) {
        int btn = 0;
        bool down = false;
        if (!parse_int_strict(argv[2], &btn) || btn < 1 || btn > 5 || !parse_bool_arg(argv[3], &down)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_mouse_button\"}");
            return 1;
        }
        uint8_t extra_mods = 0;
        if (argc >= 5 && argv[4][0]) {
            uint16_t m_u16 = 0;
            if (!parse_u16_strict(argv[4], &m_u16) || m_u16 > 255) {
                jputs(j, "{\"ok\":false,\"error\":\"invalid_mouse_mods\"}");
                return 1;
            }
            extra_mods = (uint8_t)m_u16;
        }
        uint8_t bit = (uint8_t)(1u << (btn - 1));
        if (down) g_held_mouse_mask |= bit;
        else g_held_mouse_mask &= (uint8_t)~bit;
        CGPoint pt = current_cursor_point();
        int64_t click_state = 1;
        if (down) {
            uint64_t now_ms = monotonic_ms();
            double dx = fabs((double)(pt.x - g_last_click_pt.x));
            double dy = fabs((double)(pt.y - g_last_click_pt.y));
            if (btn == g_last_click_btn && g_last_click_ms > 0 && now_ms >= g_last_click_ms &&
                (now_ms - g_last_click_ms) <= 500ULL && dx <= 6.0 && dy <= 6.0) {
                g_click_state = (g_click_state < 3) ? (g_click_state + 1) : 1;
            } else {
                g_click_state = 1;
            }
            g_last_click_ms = now_ms;
            g_last_click_btn = btn;
            g_last_click_pt = pt;
            click_state = g_click_state;
        } else {
            click_state = (btn == g_last_click_btn && g_click_state > 0) ? g_click_state : 1;
        }
        /* Wire standard: 1 = Left, 2 = Middle, 3 = Right, 4 = X1, 5 = X2. */
        CGMouseButton cgbtn = (btn == 3)
            ? kCGMouseButtonRight
            : (btn == 2 || btn >= 4)
                ? kCGMouseButtonCenter
                : kCGMouseButtonLeft;
        CGEventType ty = (btn == 3)
            ? (down ? kCGEventRightMouseDown : kCGEventRightMouseUp)
            : (btn == 2 || btn >= 4)
                ? (down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp)
                : (down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp);
        CGEventRef ev = CGEventCreateMouseEvent(NULL, ty, pt, cgbtn);
        if (ev) {
            CGEventSetIntegerValueField(ev, kCGMouseEventClickState, click_state);
            if (btn >= 4) {
                CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, btn - 1);
            }
            uint8_t eff_mods = (uint8_t)(extra_mods | g_held_mod_mask);
            CGEventSetFlags(ev, mods_to_cg_flags(eff_mods));
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"mouse-btn\"}");
        return 0;
    }
    if (strcmp(sub, "key") == 0 && argc >= 5) {
        uint16_t hid = 0, mods_u16 = 0;
        bool down = false;
        if (!parse_u16_strict(argv[2], &hid) || !parse_u16_strict(argv[3], &mods_u16) || mods_u16 > 255 || !parse_bool_arg(argv[4], &down)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_key_args\"}");
            return 1;
        }
        uint8_t mods = (uint8_t)mods_u16;
        int vk = hid_to_macos_keycode(hid);
        if (vk < 0) {
            jputs(j, "{\"ok\":false,\"error\":\"unmapped_hid_code\"}");
            return 1;
        }
        bool is_mod_hid = (hid >= 0xE0 && hid <= 0xE7);
        uint8_t mbit = is_mod_hid ? (uint8_t)(1u << (hid - 0xE0)) : 0;
        if (is_mod_hid) {
            if (down) g_held_mod_mask |= mbit;
            else g_held_mod_mask &= (uint8_t)~mbit;
        } else {
            track_held_keycode((CGKeyCode)vk, down);
        }
        CGEventRef ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)vk, down);
        if (ev) {
            if (is_mod_hid) {
                CGEventSetType(ev, kCGEventFlagsChanged);
            }
            uint8_t eff_mods = (uint8_t)((is_mod_hid && !down ? (mods & (uint8_t)~mbit) : mods) | g_held_mod_mask);
            CGEventSetFlags(ev, mods_to_cg_flags(eff_mods));
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"key\"}");
        return 0;
    }
    if (strcmp(sub, "text-utf8") == 0 && argc >= 3) {
        UniChar units[256];
        size_t len = utf8_to_utf16(argv[2], units, 256);
        size_t pos = 0;
        /* CoreGraphics truncates CGEventKeyboardSetUnicodeString past ~20 UniChars; chunk safely at <=16 without splitting surrogates. */
        while (pos < len) {
            size_t chunk = len - pos;
            if (chunk > 16) chunk = 16;
            if (chunk > 1 && units[pos + chunk - 1] >= 0xD800 && units[pos + chunk - 1] <= 0xDBFF) {
                chunk--;
            }
            CGEventRef downEv = CGEventCreateKeyboardEvent(NULL, 0, true);
            CGEventRef upEv = CGEventCreateKeyboardEvent(NULL, 0, false);
            if (downEv) {
                CGEventSetFlags(downEv, 0);
                CGEventKeyboardSetUnicodeString(downEv, (UniCharCount)chunk, units + pos);
                CGEventPost(kCGHIDEventTap, downEv);
                CFRelease(downEv);
            }
            if (upEv) {
                CGEventSetFlags(upEv, 0);
                CGEventKeyboardSetUnicodeString(upEv, (UniCharCount)chunk, units + pos);
                CGEventPost(kCGHIDEventTap, upEv);
                CFRelease(upEv);
            }
            pos += chunk;
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"text-utf8\"}");
        return 0;
    }
    if (strcmp(sub, "release-all") == 0) {
        g_held_mouse_mask = 0;
        g_held_mod_mask = 0;
        g_click_state = 0;
        g_last_click_ms = 0;
        for (size_t i = 0; i < g_held_keycode_count; i++) {
            CGEventRef ev = CGEventCreateKeyboardEvent(NULL, g_held_keycodes[i], false);
            if (ev) {
                CGEventSetFlags(ev, 0);
                CGEventPost(kCGHIDEventTap, ev);
                CFRelease(ev);
            }
        }
        g_held_keycode_count = 0;
        static const CGKeyCode mod_keys[] = {56, 59, 58, 55, 60, 62, 61, 54};
        for (size_t i = 0; i < sizeof(mod_keys) / sizeof(mod_keys[0]); i++) {
            CGEventRef ev = CGEventCreateKeyboardEvent(NULL, mod_keys[i], false);
            if (ev) {
                CGEventSetType(ev, kCGEventFlagsChanged);
                CGEventSetFlags(ev, 0);
                CGEventPost(kCGHIDEventTap, ev);
                CFRelease(ev);
            }
        }
        CGPoint pt = current_cursor_point();
        CGEventType up_types[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp};
        CGMouseButton btns[] = {kCGMouseButtonLeft, kCGMouseButtonRight, kCGMouseButtonCenter};
        for (int i = 0; i < 3; i++) {
            CGEventRef ev = CGEventCreateMouseEvent(NULL, up_types[i], pt, btns[i]);
            if (ev) {
                CGEventSetFlags(ev, 0);
                CGEventPost(kCGHIDEventTap, ev);
                CFRelease(ev);
            }
        }
        for (int bnum = 3; bnum <= 4; bnum++) {
            CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseUp, pt, kCGMouseButtonCenter);
            if (ev) {
                CGEventSetFlags(ev, 0);
                CGEventSetIntegerValueField(ev, kCGMouseEventButtonNumber, bnum);
                CGEventPost(kCGHIDEventTap, ev);
                CFRelease(ev);
            }
        }
        jputs(j, "{\"ok\":true,\"via\":\"macos-cgevent\",\"action\":\"release-all\"}");
        return 0;
    }
    jputs(j, "{\"ok\":false,\"error\":\"unknown_input_command\"}");
    return 1;
}

#define MAX_NET_PORTS_FILTER 32
#define MAX_NET_TCP_ENTRIES  128
#define MAX_NET_UDP_ENTRIES  128

typedef struct {
    int pid;
    char proc[2 * MAXCOMLEN + 1];
    uint16_t local_port;
    char remote_ip[INET6_ADDRSTRLEN];
    uint16_t remote_port;
    const char *state;
} NetTcpEntry;

typedef struct {
    int pid;
    char proc[2 * MAXCOMLEN + 1];
    uint16_t local_port;
} NetUdpEntry;

static bool port_matches_filter(const uint16_t *filter, int filter_count, uint16_t port) {
    if (port == 0) return false;
    if (filter_count <= 0) return true;
    for (int i = 0; i < filter_count; i++) {
        if (filter[i] == port) return true;
    }
    return false;
}

static bool parse_ports_csv(const char *csv, uint16_t *out, int *out_count) {
    *out_count = 0;
    if (!csv || !csv[0]) return false;
    char buf[512];
    snprintf(buf, sizeof(buf), "%s", csv);
    char *saveptr = NULL;
    for (char *tok = strtok_r(buf, ",", &saveptr); tok != NULL; tok = strtok_r(NULL, ",", &saveptr)) {
        uint16_t p = 0;
        if (!parse_u16_strict(tok, &p) || p == 0) return false;
        bool dup = false;
        for (int i = 0; i < *out_count; i++) {
            if (out[i] == p) { dup = true; break; }
        }
        if (!dup && *out_count < MAX_NET_PORTS_FILTER) {
            out[(*out_count)++] = p;
        }
    }
    return *out_count > 0;
}

static void format_in_sock_remote_ip(int family, const struct in_sockinfo *ini, char out[INET6_ADDRSTRLEN]) {
    out[0] = '\0';
    if (!ini) return;
    if (family == AF_INET6 && (ini->insi_vflag & INI_IPV6) != 0) {
        if (!inet_ntop(AF_INET6, &ini->insi_faddr.ina_6, out, INET6_ADDRSTRLEN)) {
            out[0] = '\0';
            return;
        }
        if (strncmp(out, "::ffff:", 7) == 0) {
            memmove(out, out + 7, strlen(out + 7) + 1);
        }
        return;
    }
    if (family == AF_INET || (ini->insi_vflag & INI_IPV4) != 0) {
        if (!inet_ntop(AF_INET, &ini->insi_faddr.ina_46.i46a_addr4, out, INET6_ADDRSTRLEN)) {
            out[0] = '\0';
        }
    }
}

static int handle_net_ports_cmd(int argc, const char * const *argv, JsonOut *j) {
    uint16_t filter[MAX_NET_PORTS_FILTER];
    int filter_count = 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--ports") == 0) {
            if (i + 1 >= argc || !parse_ports_csv(argv[i + 1], filter, &filter_count)) {
                jputs(j, "{\"ok\":false,\"error\":\"invalid_ports_filter\"}");
                return 2;
            }
            i++;
        }
    }

    uid_t my_uid = getuid();
    int est_bytes = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
    size_t pid_cap = est_bytes > 0 ? ((size_t)est_bytes / sizeof(pid_t)) + 128 : 1024;
    if (pid_cap > 16384) pid_cap = 16384;
    pid_t *pids = (pid_t *)calloc(pid_cap, sizeof(pid_t));
    if (!pids) {
        jputs(j, "{\"ok\":false,\"error\":\"oom_pids\"}");
        return 1;
    }

    int list_bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, (int)(pid_cap * sizeof(pid_t)));
    size_t pid_count = list_bytes > 0 ? (size_t)list_bytes / sizeof(pid_t) : 0;

    size_t fd_cap = 512;
    struct proc_fdinfo *fds = (struct proc_fdinfo *)malloc(fd_cap * sizeof(struct proc_fdinfo));
    NetTcpEntry *tcps = (NetTcpEntry *)calloc(MAX_NET_TCP_ENTRIES, sizeof(NetTcpEntry));
    NetUdpEntry *udps = (NetUdpEntry *)calloc(MAX_NET_UDP_ENTRIES, sizeof(NetUdpEntry));
    if (!fds || !tcps || !udps) {
        free(pids);
        free(fds);
        free(tcps);
        free(udps);
        jputs(j, "{\"ok\":false,\"error\":\"oom_sockets\"}");
        return 1;
    }

    int tcp_count = 0;
    int udp_count = 0;

    for (size_t p_idx = 0; p_idx < pid_count; p_idx++) {
        pid_t pid = pids[p_idx];
        if (pid <= 0) continue;

        struct proc_bsdinfo bsd;
        memset(&bsd, 0, sizeof(bsd));
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd)) != (int)sizeof(bsd)) {
            continue;
        }
        if (bsd.pbi_uid != my_uid) continue;

        char pname[2 * MAXCOMLEN + 1];
        if (bsd.pbi_name[0]) {
            snprintf(pname, sizeof(pname), "%.*s", (int)sizeof(bsd.pbi_name), bsd.pbi_name);
        } else {
            snprintf(pname, sizeof(pname), "%.*s", (int)sizeof(bsd.pbi_comm), bsd.pbi_comm);
        }

        int need_fd_bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
        if (need_fd_bytes <= 0) continue;
        size_t need_fds = (size_t)need_fd_bytes / sizeof(struct proc_fdinfo) + 16;
        if (need_fds > 32768) need_fds = 32768;
        if (need_fds > fd_cap) {
            struct proc_fdinfo *next_fds = (struct proc_fdinfo *)realloc(fds, need_fds * sizeof(struct proc_fdinfo));
            if (!next_fds) continue;
            fds = next_fds;
            fd_cap = need_fds;
        }

        int fd_bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, (int)(fd_cap * sizeof(struct proc_fdinfo)));
        if (fd_bytes <= 0) continue;
        size_t nfds = (size_t)fd_bytes / sizeof(struct proc_fdinfo);

        for (size_t f_idx = 0; f_idx < nfds; f_idx++) {
            if (fds[f_idx].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
            struct socket_fdinfo sinfo;
            memset(&sinfo, 0, sizeof(sinfo));
            int sr = proc_pidfdinfo(
                pid,
                fds[f_idx].proc_fd,
                PROC_PIDFDSOCKETINFO,
                &sinfo,
                (int)sizeof(sinfo)
            );
            if (sr != (int)sizeof(sinfo)) continue;

            int fam = sinfo.psi.soi_family;
            if (fam != AF_INET && fam != AF_INET6) continue;

            if (sinfo.psi.soi_kind == SOCKINFO_TCP) {
                if (tcp_count >= MAX_NET_TCP_ENTRIES) continue;
                const struct tcp_sockinfo *tp = &sinfo.psi.soi_proto.pri_tcp;
                const char *st_label = NULL;
                if (tp->tcpsi_state == TSI_S_LISTEN) st_label = "LISTEN";
                else if (tp->tcpsi_state == TSI_S_ESTABLISHED) st_label = "ESTABLISHED";
                else continue;

                uint16_t lport = ntohs((uint16_t)tp->tcpsi_ini.insi_lport);
                uint16_t fport = ntohs((uint16_t)tp->tcpsi_ini.insi_fport);
                if (!port_matches_filter(filter, filter_count, lport) &&
                    !port_matches_filter(filter, filter_count, fport)) {
                    continue;
                }

                NetTcpEntry *e = &tcps[tcp_count++];
                e->pid = (int)pid;
                snprintf(e->proc, sizeof(e->proc), "%s", pname);
                e->local_port = lport;
                format_in_sock_remote_ip(fam, &tp->tcpsi_ini, e->remote_ip);
                e->remote_port = ntohs((uint16_t)tp->tcpsi_ini.insi_fport);
                e->state = st_label;
            } else if (sinfo.psi.soi_kind == SOCKINFO_IN && sinfo.psi.soi_protocol == IPPROTO_UDP) {
                if (udp_count >= MAX_NET_UDP_ENTRIES) continue;
                uint16_t lport = ntohs((uint16_t)sinfo.psi.soi_proto.pri_in.insi_lport);
                if (!port_matches_filter(filter, filter_count, lport)) continue;
                bool dup_udp = false;
                for (int u = 0; u < udp_count; u++) {
                    if (udps[u].pid == (int)pid && udps[u].local_port == lport) {
                        dup_udp = true;
                        break;
                    }
                }
                if (dup_udp) continue;
                NetUdpEntry *e = &udps[udp_count++];
                e->pid = (int)pid;
                snprintf(e->proc, sizeof(e->proc), "%s", pname);
                e->local_port = lport;
            }
        }
    }

    jputs(j, "{\"ok\":true,\"via\":\"libproc\",\"tcp\":[");
    for (int i = 0; i < tcp_count; i++) {
        if (i > 0) jputs(j, ",");
        jprintf(j, "{\"pid\":%d,\"proc\":", tcps[i].pid);
        jesc(j, tcps[i].proc);
        jprintf(j, ",\"localPort\":%u,\"remoteIp\":", (unsigned)tcps[i].local_port);
        jesc(j, tcps[i].remote_ip);
        jprintf(j, ",\"remotePort\":%u,\"state\":", (unsigned)tcps[i].remote_port);
        jesc(j, tcps[i].state);
        jputs(j, "}");
    }
    jputs(j, "],\"udp\":[");
    for (int i = 0; i < udp_count; i++) {
        if (i > 0) jputs(j, ",");
        jprintf(j, "{\"pid\":%d,\"proc\":", udps[i].pid);
        jesc(j, udps[i].proc);
        jprintf(j, ",\"localPort\":%u}", (unsigned)udps[i].local_port);
    }
    jputs(j, "]}");

    free(pids);
    free(fds);
    free(tcps);
    free(udps);
    return 0;
}

static void ensure_interactive_qos(void) {
    static bool applied = false;
    if (applied) return;
    applied = true;
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    setpriority(PRIO_DARWIN_PROCESS, 0, 0);
#ifdef TASK_LATENCY_QOS_POLICY
    task_latency_qos_policy_data_t lat = { LATENCY_QOS_TIER_0 };
    task_policy_set(mach_task_self(), TASK_LATENCY_QOS_POLICY, (task_policy_t)&lat, TASK_LATENCY_QOS_POLICY_COUNT);
#endif
}

static bool retry_stale_ddc_handle(
    AvEndpoint *eps,
    int count,
    int req_idx,
    int *resolved_idx,
    bool allow_blind,
    int max_rounds,
    CachedVcp60 *cached60,
    bool *used_cache,
    DdcHandle *av
) {
    if (!used_cache || !*used_cache) return false;
    invalidate_cached_ddc();
    *used_cache = false;
    DdcHandle fresh = open_target_service(
        eps, count, req_idx, resolved_idx, allow_blind, max_rounds, cached60, used_cache
    );
    *av = fresh;
    return fresh != NULL;
}

static int panedeck_macos_dispatch_inner(int argc, const char * const *argv, JsonOut *j) {
    ensure_interactive_qos();
    if (argc < 1 || !argv || !argv[0]) {
        jputs(j, "{\"ok\":false,\"error\":\"missing_command\"}");
        return 2;
    }

    const char *cmd = argv[0];
    if (strcmp(cmd, "audio-devices") == 0 || strcmp(cmd, "audio-set-output") == 0) {
        return handle_audio_cmds(argc, argv, j);
    }
    if (strcmp(cmd, "net-ports") == 0) {
        return handle_net_ports_cmd(argc, argv, j);
    }
    if (strcmp(cmd, "input") == 0) {
        return handle_input_cmd(argc, argv, j);
    }
    if (strcmp(cmd, "lock-screen") == 0) {
        return handle_lock_screen_cmd(j);
    }
    if (strcmp(cmd, "wake") == 0) {
        IOPMAssertionID aid = 0;
        IOReturn st = declare_fresh_wake_activity(CFSTR("PaneDeck display wake"), &aid);
        if (st != kIOReturnSuccess) {
            jprintf(j, "{\"ok\":false,\"error\":\"wake_failed\",\"code\":%d}", (int)st);
            return 1;
        }
        jprintf(j, "{\"ok\":true,\"assertionId\":%u}", (unsigned)aid);
        return 0;
    }
    if (strcmp(cmd, "retrain-display") == 0) {
        return run_retrain_display_cmd(argc, argv, j);
    }
    if (strcmp(cmd, "displays") == 0) {
        return handle_displays_cmd(argc, argv, j);
    }
    if (strcmp(cmd, "display") == 0) {
        return handle_display_cmd(j);
    }
    if (strcmp(cmd, "mirror") == 0) {
        return handle_mirror_cmd(j);
    }
    if (strcmp(cmd, "gamma-set") == 0 || strcmp(cmd, "gamma-get") == 0) {
        return handle_gamma_cmd(argc, argv, j);
    }

    AvEndpoint eps[MAX_SERVICES];
    int count = enumerate_endpoints(eps, MAX_SERVICES);

    if (strcmp(cmd, "list") == 0) {
        jputs(j, "{\"ok\":true,\"endpoints\":[");
        for (int i = 0; i < count; i++) {
            bool responsive = false;
            uint16_t input_val = 0, bright = 0, dummy = 0;
            DdcHandle av = open_ddc_handle(eps[i].service);
            if (av) {
                if (ddc_read_vcp(av, 0x10, &bright, &dummy, NULL, 2) == 0) {
                    responsive = true;
                    ddc_read_vcp(av, 0x60, &input_val, &dummy, NULL, 2);
                }
                close_ddc_handle(av);
            }
            if (i > 0) jputs(j, ",");
            jprintf(j, "{\"index\":%d,\"location\":", i);
            jesc(j, eps[i].location);
            jprintf(j, ",\"responsive\":%s,\"brightness\":%u,\"input\":%u}",
                    responsive ? "true" : "false", bright, input_val);
        }
        jputs(j, "]}");
        release_endpoints(eps, count);
        return 0;
    }

    bool bad_service = false;
    int req_idx = parse_int_flag(argc, argv, 1, "--service", -1, &bad_service);
    if (bad_service || (has_flag(argc, argv, 1, "--service") && req_idx < 0)) {
        jputs(j, "{\"ok\":false,\"error\":\"invalid_service_index\"}");
        release_endpoints(eps, count);
        return 2;
    }

    uint16_t parsed_vcp = 0;
    uint16_t parsed_val = 0;
    if (strcmp(cmd, "get") == 0) {
        if (argc < 2 || !parse_u16_strict(argv[1], &parsed_vcp) || parsed_vcp > 0xFF) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_vcp_code\"}");
            release_endpoints(eps, count);
            return 2;
        }
    } else if (strcmp(cmd, "set") == 0) {
        if (argc < 2 || !parse_u16_strict(argv[1], &parsed_vcp) || parsed_vcp > 0xFF) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_vcp_code\"}");
            release_endpoints(eps, count);
            return 2;
        }
        if (argc < 3 || !parse_u16_strict(argv[2], &parsed_val)) {
            jputs(j, "{\"ok\":false,\"error\":\"invalid_vcp_value\"}");
            release_endpoints(eps, count);
            return 2;
        }
    }

    int resolved_idx = -1;
    bool is_fast_status = (strcmp(cmd, "status") == 0 && has_flag(argc, argv, 1, "--fast"));
    bool is_write_cmd = (strcmp(cmd, "set") == 0);
    bool allow_blind = (is_write_cmd && parsed_vcp == 0xD6);
    int max_rounds = is_write_cmd ? 2 : (is_fast_status ? 1 : 2);
    CachedVcp60 cached60 = {0};
    bool used_cache = false;
    DdcHandle av = open_target_service(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache);
    if (!av) {
        jputs(j, "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}");
        release_endpoints(eps, count);
        return 1;
    }

    int rc = 0;
    bool ddc_comm_failed = false;
    if (strcmp(cmd, "status") == 0) {
        static const uint8_t full_codes[] = {
            0x10, 0x12, 0x14, 0x60, 0x62, 0x86, 0x87, 0x8D,
            0xA5, 0xAC, 0xAE, 0xD6, 0xDC, 0xDF, 0xE0, 0xE6, 0xE9, 0xEB, 0xF0
        };
        static const uint8_t fast_codes[] = {
            0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC
        };
        const uint8_t *codes = is_fast_status ? fast_codes : full_codes;
        size_t code_count = is_fast_status ? sizeof(fast_codes) : sizeof(full_codes);
        int ok_count = 0;
        jprintf(j, "{\"ok\":true,\"serviceIndex\":%d,\"transport\":\"macos-ddc\",\"values\":{", resolved_idx);
        bool first = true;
        for (size_t i = 0; i < code_count; i++) {
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            int r = -1;
            if (codes[i] == 0x60 && cached60.valid) {
                cur = cached60.cur;
                maxv = cached60.maxv;
                vtype = cached60.vtype;
                r = 0;
            } else {
                r = ddc_read_vcp(av, codes[i], &cur, &maxv, &vtype, 2);
                if (r != 0 && i == 0 && used_cache &&
                    retry_stale_ddc_handle(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache, &av)) {
                    r = (codes[i] == 0x60 && cached60.valid)
                        ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
                        : ddc_read_vcp(av, codes[i], &cur, &maxv, &vtype, 2);
                }
            }
            if (!av) break;
            if (r == 0) {
                if (!first) jputs(j, ",");
                first = false;
                ok_count++;
                jprintf(j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        codes[i], codes[i], cur, maxv, vtype);
            }
        }
        if (ok_count == 0) ddc_comm_failed = true;
        jprintf(j, "},\"responsive\":%s}", ok_count > 0 ? "true" : "false");
    } else if (strcmp(cmd, "safe-snapshot") == 0) {
        static const uint8_t safe_codes[] = {
            0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC,
            0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8,
            0xE9, 0xEB, 0xF0, 0xF1, 0xF4, 0xF5, 0xF6
        };
        size_t code_count = sizeof(safe_codes);
        int ok_count = 0;
        jprintf(j, "{\"ok\":true,\"readOnly\":true,\"serviceIndex\":%d,\"transport\":\"macos-ddc\",\"probedCount\":%zu,\"values\":{",
                resolved_idx, code_count);
        bool first = true;
        for (size_t i = 0; i < code_count; i++) {
            uint8_t v = safe_codes[i];
            if (v == 0x04 || v == 0x05 || v == 0x06 || v == 0x08 || v == 0x0A || v == 0xB0) continue;
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            int r = (v == 0x60 && cached60.valid)
                ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
                : ddc_read_vcp(av, v, &cur, &maxv, &vtype, 2);
            if (r != 0 && i == 0 && used_cache && !(v == 0x60 && cached60.valid) &&
                retry_stale_ddc_handle(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache, &av)) {
                r = (v == 0x60 && cached60.valid)
                    ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
                    : ddc_read_vcp(av, v, &cur, &maxv, &vtype, 2);
            }
            if (!av) break;
            if (r == 0) {
                if (!first) jputs(j, ",");
                first = false;
                ok_count++;
                jprintf(j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        v, v, cur, maxv, vtype);
            }
        }
        if (ok_count == 0) ddc_comm_failed = true;
        jprintf(j, "},\"responsive\":%s}", ok_count > 0 ? "true" : "false");
    } else if (strcmp(cmd, "caps") == 0) {
        char caps[8192];
        int len = ddc_read_caps(av, caps, sizeof(caps));
        if (len == 0 && used_cache &&
            retry_stale_ddc_handle(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache, &av)) {
            len = ddc_read_caps(av, caps, sizeof(caps));
        }
        if (len == 0) ddc_comm_failed = true;
        jprintf(j, "{\"ok\":%s,\"serviceIndex\":%d,\"length\":%d,\"capabilities\":",
                len > 0 ? "true" : "false", resolved_idx, len);
        jesc(j, caps);
        jputs(j, "}");
    } else if (strcmp(cmd, "get") == 0) {
        uint8_t vcp = (uint8_t)parsed_vcp;
        uint16_t cur = 0, maxv = 0;
        uint8_t vtype = 0;
        int r = (vcp == 0x60 && cached60.valid)
            ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
            : ddc_read_vcp(av, vcp, &cur, &maxv, &vtype, 3);
        if (r < 0 && used_cache && !(vcp == 0x60 && cached60.valid) &&
            retry_stale_ddc_handle(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache, &av)) {
            r = (vcp == 0x60 && cached60.valid)
                ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
                : ddc_read_vcp(av, vcp, &cur, &maxv, &vtype, 3);
        }
        if (r == 0) {
            jprintf(j, "{\"ok\":true,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                    resolved_idx, vcp, vcp, cur, maxv, vtype);
        } else {
            if (r < 0) ddc_comm_failed = true;
            jprintf(j, "{\"ok\":false,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"error\":\"%s\"}",
                    resolved_idx, vcp, r == 1 ? "unsupported" : "no_response");
        }
    } else if (strcmp(cmd, "set") == 0) {
        uint8_t vcp = (uint8_t)parsed_vcp;
        uint16_t val = parsed_val;
        int r = ddc_write_vcp(av, vcp, val, 3);
        if (r != 0 && used_cache &&
            retry_stale_ddc_handle(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60, &used_cache, &av)) {
            r = ddc_write_vcp(av, vcp, val, 3);
        }
        if (r == 0) {
            uint16_t cur = val, maxv = 0;
            uint8_t vtype = 0;
            bool verified = false;
            if (vcp != 0xD6 && vcp != 0x60) {
                usleep(40000);
                verified = (ddc_read_vcp(av, vcp, &cur, &maxv, &vtype, 2) == 0);
            }
            jprintf(j, "{\"ok\":true,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"written\":%u,\"verified\":%s,\"current\":%u,\"max\":%u}",
                    resolved_idx, vcp, val, verified ? "true" : "false", cur, maxv);
        } else {
            ddc_comm_failed = true;
            jprintf(j, "{\"ok\":false,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"error\":\"write_failed\"}",
                    resolved_idx, vcp);
        }
    } else if (strcmp(cmd, "scan") == 0) {
        jprintf(j, "{\"ok\":true,\"serviceIndex\":%d,\"values\":{", resolved_idx);
        bool first = true;
        int ok_count = 0;
        for (int v = 0; v <= 0xFF; v++) {
            if (v == 0x04 || v == 0x05 || v == 0x06 || v == 0x08 || v == 0x0A || v == 0xB0) continue;
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            if (ddc_read_vcp(av, (uint8_t)v, &cur, &maxv, &vtype, 2) == 0) {
                if (!first) jputs(j, ",");
                first = false;
                ok_count++;
                jprintf(j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        v, v, cur, maxv, vtype);
            }
        }
        if (ok_count == 0) ddc_comm_failed = true;
        jputs(j, "}}");
    } else {
        jputs(j, "{\"ok\":false,\"error\":\"invalid_arguments\"}");
        rc = 2;
    }

    if (av) {
        if (ddc_comm_failed && used_cache) {
            invalidate_cached_ddc();
        } else if (!g_cached_ddc.valid || g_cached_ddc.handle != av) {
            close_ddc_handle(av);
        }
    }
    release_endpoints(eps, count);
    return rc;
}

int panedeck_macos_dispatch(int argc, const char * const *argv, char *out_buf, size_t out_cap) {
    JsonOut j = { out_buf, out_cap, 0, false };
    if (out_buf && out_cap > 0) out_buf[0] = '\0';
    int rc = panedeck_macos_dispatch_inner(argc, argv, &j);
    if (j.overflow && out_buf && out_cap > 0) {
        snprintf(out_buf, out_cap, "{\"ok\":false,\"error\":\"macos_shim_output_overflow\"}");
        return 1;
    }
    return rc;
}
