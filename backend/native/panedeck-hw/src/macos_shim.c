#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreGraphics/CoreGraphics.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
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
} JsonOut;

static void jappend(JsonOut *j, const char *s, size_t n) {
    if (!j || !j->buf || j->cap == 0 || j->len >= j->cap - 1) return;
    size_t avail = j->cap - 1 - j->len;
    size_t copy_n = n < avail ? n : avail;
    memcpy(j->buf + j->len, s, copy_n);
    j->len += copy_n;
    j->buf[j->len] = '\0';
}

static void jputs(JsonOut *j, const char *s) {
    if (s) jappend(j, s, strlen(s));
}

static void jprintf(JsonOut *j, const char *fmt, ...) {
    if (!j || !j->buf || j->cap == 0 || j->len >= j->cap - 1) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(j->buf + j->len, j->cap - j->len, fmt, ap);
    va_end(ap);
    if (n > 0) {
        size_t adv = (size_t)n;
        if (j->len + adv >= j->cap) {
            j->len = j->cap - 1;
        } else {
            j->len += adv;
        }
    }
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
    io_service_t service;
} AvEndpoint;

#if defined(__arm64__) || defined(__aarch64__)
typedef IOAVServiceRef DdcHandle;
#else
typedef struct {
    io_service_t i2c_svc;
    IOI2CConnectRef connect;
} IntelI2cHandle;
typedef IntelI2cHandle *DdcHandle;
#endif

static int enumerate_endpoints(AvEndpoint *out, int max_out) {
    io_iterator_t iter = 0;
#if defined(__arm64__) || defined(__aarch64__)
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
        ep->index = count;
        ep->service = svc;
        snprintf(ep->location, sizeof(ep->location), "Unknown");
        CFTypeRef loc = IORegistryEntryCreateCFProperty(svc, CFSTR("Location"), kCFAllocatorDefault, 0);
        if (loc && CFGetTypeID(loc) == CFStringGetTypeID()) {
            CFStringGetCString((CFStringRef)loc, ep->location, sizeof(ep->location), kCFStringEncodingUTF8);
        }
        if (loc) CFRelease(loc);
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
        IOItemCount bus_count = 0;
        if (IOFBGetI2CInterfaceCount(fb, &bus_count) == kIOReturnSuccess) {
            for (IOItemCount bus = 0; bus < bus_count && count < max_out; bus++) {
                io_service_t iface = IO_OBJECT_NULL;
                if (IOFBCopyI2CInterfaceForBus(fb, (IOOptionBits)bus, &iface) == kIOReturnSuccess && iface != IO_OBJECT_NULL) {
                    AvEndpoint *ep = &out[count];
                    ep->index = count;
                    ep->service = iface;
                    snprintf(ep->location, sizeof(ep->location), "External");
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

static bool hw_i2c_write(DdcHandle h, const uint8_t *buf, size_t len) {
#if defined(__arm64__) || defined(__aarch64__)
    return IOAVServiceWriteI2C(h, DDC_CHIP_ADDR, DDC_DATA_ADDR, (void *)buf, (uint32_t)len) == kIOReturnSuccess;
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
    return IOAVServiceReadI2C(h, DDC_CHIP_ADDR, DDC_DATA_ADDR, buf, (uint32_t)len) == kIOReturnSuccess;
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
        usleep(45000);
        uint8_t recv[12] = {0};
        if (!hw_i2c_read(av, recv, sizeof(recv))) {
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
    size_t total = 0;
    uint16_t offset = 0;
    for (int iter = 0; iter < 128; iter++) {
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
            if (recv[2] != 0xE3) {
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
            if (data_len > (int)(sizeof(recv) - 5)) {
                data_len = (int)(sizeof(recv) - 5);
            }
            if (total + (size_t)data_len >= buf_size - 1) {
                data_len = (int)(buf_size - 1 - total);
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

static DdcHandle open_target_service(
    AvEndpoint *eps,
    int count,
    int requested_idx,
    int *resolved_idx,
    bool allow_blind_fallback,
    int max_rounds,
    CachedVcp60 *cached60
) {
    if (cached60) cached60->valid = false;
    if (requested_idx >= 0) {
        if (requested_idx >= count) return NULL;
        DdcHandle av = open_ddc_handle(eps[requested_idx].service);
        if (av && resolved_idx) *resolved_idx = requested_idx;
        return av;
    }
    if (max_rounds < 1) max_rounds = 1;
    for (int round = 0; round < max_rounds; round++) {
        for (int i = 0; i < count; i++) {
            if (strcmp(eps[i].location, "External") != 0) continue;
            DdcHandle av = open_ddc_handle(eps[i].service);
            if (!av) continue;
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            if (ddc_read_vcp(av, 0x60, &cur, &maxv, &vtype, 2) == 0 && cur > 0) {
                if (resolved_idx) *resolved_idx = i;
                if (cached60) {
                    cached60->valid = true;
                    cached60->cur = cur;
                    cached60->maxv = maxv;
                    cached60->vtype = vtype;
                }
                return av;
            }
            close_ddc_handle(av);
        }
        for (int i = 0; i < count; i++) {
            if (strcmp(eps[i].location, "External") != 0) continue;
            DdcHandle av = open_ddc_handle(eps[i].service);
            if (!av) continue;
            uint16_t cur = 0, maxv = 0;
            if (ddc_read_vcp(av, 0x10, &cur, &maxv, NULL, 2) == 0 ||
                ddc_read_vcp(av, 0xDF, &cur, &maxv, NULL, 2) == 0) {
                if (resolved_idx) *resolved_idx = i;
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

static uint16_t parse_num(const char *s) {
    return (uint16_t)strtoul(s, NULL, 0);
}

static int parse_int_flag(int argc, const char * const *argv, int start_idx, const char *flag, int fallback) {
    for (int i = start_idx; i + 1 < argc; i++) {
        if (strcmp(argv[i], flag) == 0) return atoi(argv[i + 1]);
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
    int ext_svc[MAX_SERVICES];
    int ext_svc_count = 0;
    for (int i = 0; i < ep_count; i++) {
        if (strcmp(eps[i].location, "External") == 0) {
            ext_svc[ext_svc_count++] = i;
        }
    }

    jputs(j, "{\"ok\":true,\"displays\":[");
    bool first = true;
    int ext_cursor = 0;
    for (uint32_t i = 0; i < dcount; i++) {
        CGDirectDisplayID did = displays[i];
        uint32_t vendor = CGDisplayVendorNumber(did);
        if (vendor == 0x756e6b6e) continue;
        bool builtin = CGDisplayIsBuiltin(did) != 0;
        bool is_main = CGDisplayIsMain(did) != 0;
        bool asleep = CGDisplayIsAsleep(did) != 0;
        bool mirrored = CGDisplayMirrorsDisplay(did) != kCGNullDirectDisplay;
        uint32_t model = CGDisplayModelNumber(did);
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(did);
        size_t pw = mode ? CGDisplayModeGetPixelWidth(mode) : CGDisplayPixelsWide(did);
        size_t ph = mode ? CGDisplayModeGetPixelHeight(mode) : CGDisplayPixelsHigh(did);
        double hz = mode ? CGDisplayModeGetRefreshRate(mode) : 0.0;
        if (mode) CGDisplayModeRelease(mode);

        char pnp[4] = "";
        decode_pnp_u32(vendor, pnp);
        bool edid_missing = (!builtin && vendor == 0);
        int svc_idx = -1;
        bool ddc_supported = false;
        /* Never probe IOAVService I2C when vendor == 0 (Zero-EDID fallback): concurrent DP AUX traffic corrupts EDID recovery */
        if (!builtin && !mirrored && !edid_missing && ext_cursor < ext_svc_count) {
            svc_idx = ext_svc[ext_cursor++];
            if (!skip_ddc_probe) {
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
        } else if (pnp[0]) {
            snprintf(name_buf, sizeof(name_buf), "%s %04X", pnp, (unsigned)(model & 0xFFFF));
        } else {
            snprintf(name_buf, sizeof(name_buf), "External Display %u", (unsigned)i + 1);
        }

        jputs(j, "{\"id\":");
        jesc(j, id_str);
        jprintf(j, ",\"index\":%u", (unsigned)i);
        if (svc_idx >= 0) {
            jprintf(j, ",\"serviceIndex\":%d", svc_idx);
        } else {
            jputs(j, ",\"serviceIndex\":null");
        }
        jputs(j, ",\"name\":");
        jesc(j, name_buf);
        jprintf(j, ",\"vendorHex\":\"%x\",\"modelHex\":\"0x%04X\",\"edidPnp\":", (unsigned)vendor, (unsigned)(model & 0xFFFF));
        jesc(j, pnp[0] ? pnp : "");
        jprintf(j, ",\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":%.2f,\"aspectRatio\":", pw, ph, hz);
        jesc(j, derive_aspect_ratio(pw, ph));
        jprintf(j, ",\"builtin\":%s,\"isMain\":%s,\"asleep\":%s,\"mirrored\":%s,\"edidMissing\":%s,\"ddcSupported\":%s,\"transport\":",
                builtin ? "true" : "false",
                is_main ? "true" : "false",
                asleep ? "true" : "false",
                mirrored ? "true" : "false",
                edid_missing ? "true" : "false",
                ddc_supported ? "true" : "false");
        jesc(j, ddc_supported ? "ddc-native" : "software-gamma");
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
        if (has_zero_vendor_fallback) {
            jprintf(
                j,
                "{\"ok\":true,\"asleep\":%s,\"physicalCount\":0,\"edidMissing\":true,\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":%.2f,\"mirrored\":false,\"ghostExtendedRisk\":false}",
                fb_asleep ? "true" : "false",
                fb_pw,
                fb_ph,
                fb_hz
            );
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
    jprintf(
        j,
        "{\"ok\":true,\"pixelWidth\":%zu,\"pixelHeight\":%zu,\"refreshHz\":%.2f,\"asleep\":%s,\"physicalCount\":%d,\"edidMissing\":false,\"mirrored\":%s,\"ghostExtendedRisk\":%s,\"vendorHex\":\"%x\",\"modelHex\":\"0x%04X\",\"edidPnp\":",
        pw,
        ph,
        hz,
        asleep ? "true" : "false",
        same_count,
        mirrored ? "true" : "false",
        ghost_risk ? "true" : "false",
        (unsigned)vendor,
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
    CGError err = CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
    if (err != kCGErrorSuccess) {
        CGCancelDisplayConfiguration(cfg);
        jprintf(j, "{\"ok\":false,\"error\":\"cg_complete_failed\",\"code\":%d}", (int)err);
        return 1;
    }
    jprintf(j, "{\"ok\":true,\"primary\":%u,\"mirroredCount\":%d,\"panelCount\":%d}",
            (unsigned)primary, mirrored_count, dup_count);
    return 0;
}

static CGDirectDisplayID resolve_gamma_target(const char *display_id_str) {
    if (display_id_str && strncmp(display_id_str, "cg-", 3) == 0) {
        unsigned long parsed = strtoul(display_id_str + 3, NULL, 10);
        if (parsed > 0) return (CGDirectDisplayID)parsed;
    }
    return CGMainDisplayID();
}

static int handle_gamma_cmd(int argc, const char * const *argv, JsonOut *j) {
    const char *cmd = argv[0];
    const char *did_str = parse_str_flag(argc, argv, 1, "--display");
    CGDirectDisplayID target = resolve_gamma_target(did_str);
    if (strcmp(cmd, "gamma-get") == 0) {
        int pct = recall_gamma(target);
        jprintf(j, "{\"ok\":true,\"displayId\":\"cg-%u\",\"brightness\":%d,\"transport\":\"software-gamma\"}",
                (unsigned)target, pct);
        return 0;
    }
    if (argc < 2) {
        jputs(j, "{\"ok\":false,\"error\":\"missing_brightness\"}");
        return 2;
    }
    int pct = atoi(argv[1]);
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;
    float scale = 0.15f + 0.85f * ((float)pct / 100.0f);
    CGError err = CGSetDisplayTransferByFormula(
        target,
        0.0f, scale, 1.0f,
        0.0f, scale, 1.0f,
        0.0f, scale, 1.0f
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
    int sleep_ms = parse_int_flag(argc, argv, 1, "--sleep-ms", 2400);
    if (sleep_ms < 1000) sleep_ms = 1000;
    if (sleep_ms > 5000) sleep_ms = 5000;

    /* Release our own wake assertion first so pmset displaysleepnow drops DCP link power cleanly */
    release_last_wake_assertion();

    pid_t pid = 0;
    char *pmset_argv[] = { (char *)"/usr/bin/pmset", (char *)"displaysleepnow", NULL };
    int spawn_rc = posix_spawn(&pid, "/usr/bin/pmset", NULL, NULL, pmset_argv, environ);
    if (spawn_rc != 0) {
        jprintf(j, "{\"ok\":false,\"error\":\"pmset_spawn_failed\",\"code\":%d}", spawn_rc);
        return 1;
    }
    int status = 0;
    (void)waitpid(pid, &status, 0);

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

int panedeck_macos_dispatch(int argc, const char * const *argv, char *out_buf, size_t out_cap) {
    JsonOut j = { out_buf, out_cap, 0 };
    if (out_buf && out_cap > 0) out_buf[0] = '\0';

    if (argc < 1 || !argv || !argv[0]) {
        jputs(&j, "{\"ok\":false,\"error\":\"missing_command\"}");
        return 2;
    }

    const char *cmd = argv[0];
    if (strcmp(cmd, "audio-devices") == 0 || strcmp(cmd, "audio-set-output") == 0) {
        return handle_audio_cmds(argc, argv, &j);
    }
    if (strcmp(cmd, "wake") == 0) {
        IOPMAssertionID aid = 0;
        IOReturn st = declare_fresh_wake_activity(CFSTR("PaneDeck display wake"), &aid);
        if (st != kIOReturnSuccess) {
            jprintf(&j, "{\"ok\":false,\"error\":\"wake_failed\",\"code\":%d}", (int)st);
            return 1;
        }
        jprintf(&j, "{\"ok\":true,\"assertionId\":%u}", (unsigned)aid);
        return 0;
    }
    if (strcmp(cmd, "retrain-display") == 0) {
        return run_retrain_display_cmd(argc, argv, &j);
    }
    if (strcmp(cmd, "displays") == 0) {
        return handle_displays_cmd(argc, argv, &j);
    }
    if (strcmp(cmd, "display") == 0) {
        return handle_display_cmd(&j);
    }
    if (strcmp(cmd, "mirror") == 0) {
        return handle_mirror_cmd(&j);
    }
    if (strcmp(cmd, "gamma-set") == 0 || strcmp(cmd, "gamma-get") == 0) {
        return handle_gamma_cmd(argc, argv, &j);
    }

    AvEndpoint eps[MAX_SERVICES];
    int count = enumerate_endpoints(eps, MAX_SERVICES);

    if (strcmp(cmd, "list") == 0) {
        jputs(&j, "{\"ok\":true,\"endpoints\":[");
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
            if (i > 0) jputs(&j, ",");
            jprintf(&j, "{\"index\":%d,\"location\":", i);
            jesc(&j, eps[i].location);
            jprintf(&j, ",\"responsive\":%s,\"brightness\":%u,\"input\":%u}",
                    responsive ? "true" : "false", bright, input_val);
        }
        jputs(&j, "]}");
        release_endpoints(eps, count);
        return 0;
    }

    int req_idx = parse_int_flag(argc, argv, 1, "--service", -1);
    int resolved_idx = -1;
    bool is_fast_status = (strcmp(cmd, "status") == 0 && has_flag(argc, argv, 1, "--fast"));
    bool is_write_cmd = (strcmp(cmd, "set") == 0);
    bool allow_blind = (strcmp(cmd, "set") == 0 && argc >= 2 && parse_num(argv[1]) == 0xD6);
    int max_rounds = is_write_cmd ? 4 : (is_fast_status ? 1 : 2);
    CachedVcp60 cached60 = {0};
    DdcHandle av = open_target_service(eps, count, req_idx, &resolved_idx, allow_blind, max_rounds, &cached60);
    if (!av) {
        jputs(&j, "{\"ok\":false,\"error\":\"No responsive external DDC endpoint available\"}");
        release_endpoints(eps, count);
        return 1;
    }

    int rc = 0;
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
        jprintf(&j, "{\"ok\":true,\"serviceIndex\":%d,\"values\":{", resolved_idx);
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
            }
            if (r == 0) {
                if (!first) jputs(&j, ",");
                first = false;
                ok_count++;
                jprintf(&j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        codes[i], codes[i], cur, maxv, vtype);
            }
        }
        jprintf(&j, "},\"responsive\":%s}", ok_count > 0 ? "true" : "false");
    } else if (strcmp(cmd, "safe-snapshot") == 0) {
        static const uint8_t safe_codes[] = {
            0x10, 0x12, 0x14, 0x60, 0x62, 0x8D, 0xA5, 0xD6, 0xDC,
            0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8,
            0xE9, 0xEB, 0xF0, 0xF1, 0xF4, 0xF5, 0xF6
        };
        size_t code_count = sizeof(safe_codes);
        int ok_count = 0;
        jprintf(&j, "{\"ok\":true,\"readOnly\":true,\"serviceIndex\":%d,\"probedCount\":%zu,\"values\":{",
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
            if (r == 0) {
                if (!first) jputs(&j, ",");
                first = false;
                ok_count++;
                jprintf(&j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        v, v, cur, maxv, vtype);
            }
        }
        jprintf(&j, "},\"responsive\":%s}", ok_count > 0 ? "true" : "false");
    } else if (strcmp(cmd, "caps") == 0) {
        char caps[8192];
        int len = ddc_read_caps(av, caps, sizeof(caps));
        jprintf(&j, "{\"ok\":%s,\"serviceIndex\":%d,\"length\":%d,\"capabilities\":",
                len > 0 ? "true" : "false", resolved_idx, len);
        jesc(&j, caps);
        jputs(&j, "}");
    } else if (strcmp(cmd, "get") == 0 && argc >= 2) {
        uint8_t vcp = (uint8_t)parse_num(argv[1]);
        uint16_t cur = 0, maxv = 0;
        uint8_t vtype = 0;
        int r = (vcp == 0x60 && cached60.valid)
            ? (cur = cached60.cur, maxv = cached60.maxv, vtype = cached60.vtype, 0)
            : ddc_read_vcp(av, vcp, &cur, &maxv, &vtype, 3);
        if (r == 0) {
            jprintf(&j, "{\"ok\":true,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                    resolved_idx, vcp, vcp, cur, maxv, vtype);
        } else {
            jprintf(&j, "{\"ok\":false,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"error\":\"%s\"}",
                    resolved_idx, vcp, r == 1 ? "unsupported" : "no_response");
        }
    } else if (strcmp(cmd, "set") == 0 && argc >= 3) {
        uint8_t vcp = (uint8_t)parse_num(argv[1]);
        uint16_t val = parse_num(argv[2]);
        int r = ddc_write_vcp(av, vcp, val, 3);
        if (r == 0) {
            uint16_t cur = val, maxv = 0;
            uint8_t vtype = 0;
            bool verified = false;
            if (vcp != 0xD6 && vcp != 0x60) {
                usleep(40000);
                verified = (ddc_read_vcp(av, vcp, &cur, &maxv, &vtype, 2) == 0);
            }
            jprintf(&j, "{\"ok\":true,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"written\":%u,\"verified\":%s,\"current\":%u,\"max\":%u}",
                    resolved_idx, vcp, val, verified ? "true" : "false", cur, maxv);
        } else {
            jprintf(&j, "{\"ok\":false,\"serviceIndex\":%d,\"vcp\":\"0x%02X\",\"error\":\"write_failed\"}",
                    resolved_idx, vcp);
        }
    } else if (strcmp(cmd, "scan") == 0) {
        jprintf(&j, "{\"ok\":true,\"serviceIndex\":%d,\"values\":{", resolved_idx);
        bool first = true;
        for (int v = 0; v <= 0xFF; v++) {
            if (v == 0x04 || v == 0x05 || v == 0x06 || v == 0x08 || v == 0x0A || v == 0xB0) continue;
            uint16_t cur = 0, maxv = 0;
            uint8_t vtype = 0;
            if (ddc_read_vcp(av, (uint8_t)v, &cur, &maxv, &vtype, 2) == 0) {
                if (!first) jputs(&j, ",");
                first = false;
                jprintf(&j, "\"0x%02X\":{\"code\":%u,\"current\":%u,\"max\":%u,\"type\":%u}",
                        v, v, cur, maxv, vtype);
            }
        }
        jputs(&j, "}}");
    } else {
        jputs(&j, "{\"ok\":false,\"error\":\"invalid_arguments\"}");
        rc = 2;
    }

    close_ddc_handle(av);
    release_endpoints(eps, count);
    return rc;
}
