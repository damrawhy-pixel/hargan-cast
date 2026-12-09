#pragma once

/**
 * While Remote Play runs, pings the console once a second (ICMP echo, as `ping`
 * does) and reports each round trip in milliseconds through `on_rtt`, from its own
 * thread. The stream itself carries no clock both sides share, so this is how its
 * network delay is seen. `host` is an IPv4 address; anything else is skipped.
 * Best effort: a console that stops answering just stops the reports.
 */
void pinger_start(const char *host, void (*on_rtt)(double ms));
void pinger_stop(void);
