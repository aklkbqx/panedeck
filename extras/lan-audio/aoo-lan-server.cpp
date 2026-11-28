// Local LAN AOO rendezvous server for SonoBus (PaneDeck LAN audio bridge).
// Keeps all peer discovery strictly on the local LAN (zero external server).
#include "aoo/aoo.h"
#include "aoo/aoo_net.hpp"

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <thread>

static aoo::net::iserver* g_server = nullptr;
static std::atomic<bool> g_running{true};

static void on_signal(int) {
    g_running.store(false);
    if (g_server) {
        g_server->quit();
    }
}

static int32_t on_server_event(void*, const aoo_event** events, int32_t count) {
    for (int32_t i = 0; i < count; ++i) {
        const aoo_event* ev = events[i];
        switch (ev->type) {
            case AOONET_SERVER_USER_JOIN_EVENT: {
                auto* e = reinterpret_cast<const aoonet_server_user_event*>(ev);
                std::printf("[aoo-lan-server] user_join: %s\n", e->name ? e->name : "?");
                break;
            }
            case AOONET_SERVER_USER_LEAVE_EVENT: {
                auto* e = reinterpret_cast<const aoonet_server_user_event*>(ev);
                std::printf("[aoo-lan-server] user_leave: %s\n", e->name ? e->name : "?");
                break;
            }
            case AOONET_SERVER_GROUP_JOIN_EVENT: {
                auto* e = reinterpret_cast<const aoonet_server_group_event*>(ev);
                std::printf("[aoo-lan-server] group_join: group=%s user=%s\n",
                            e->group ? e->group : "?", e->user ? e->user : "?");
                break;
            }
            case AOONET_SERVER_GROUP_LEAVE_EVENT: {
                auto* e = reinterpret_cast<const aoonet_server_group_event*>(ev);
                std::printf("[aoo-lan-server] group_leave: group=%s user=%s\n",
                            e->group ? e->group : "?", e->user ? e->user : "?");
                break;
            }
            case AOONET_SERVER_ERROR_EVENT: {
                auto* e = reinterpret_cast<const aoonet_server_event*>(ev);
                std::printf("[aoo-lan-server] error: code=%d msg=%s\n",
                            e->result, e->errormsg ? e->errormsg : "");
                break;
            }
            default:
                break;
        }
    }
    std::fflush(stdout);
    return 0;
}

int main(int argc, char** argv) {
    int port = 10999;
    if (argc >= 2) {
        int parsed = std::atoi(argv[1]);
        if (parsed > 0 && parsed <= 65535) {
            port = parsed;
        }
    }

    aoo_initialize();

    int32_t err = 0;
    aoo::net::iserver::pointer server(aoo::net::iserver::create(port, &err));
    if (!server || err != 0) {
        std::fprintf(stderr, "[aoo-lan-server] failed to bind port %d (err=%d)\n", port, err);
        return 1;
    }

    g_server = server.get();
    std::signal(SIGINT, on_signal);
    std::signal(SIGTERM, on_signal);

    std::printf("[aoo-lan-server] listening on port %d (TCP+UDP)\n", port);
    std::fflush(stdout);

    std::thread event_thread([&server]() {
        while (g_running.load()) {
            server->handle_events(on_server_event, nullptr);
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
        }
    });

    int32_t rc = server->run();
    g_running.store(false);
    if (event_thread.joinable()) {
        event_thread.join();
    }
    g_server = nullptr;
    aoo_terminate();
    return rc == 0 ? 0 : 1;
}
