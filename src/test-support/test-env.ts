/** Tests run against React's development build, the only one that exports `act`. */
process.env.NODE_ENV = "test";

/** Tests never send crash reports or usage counts. */
process.env.GLOOMBERB_NO_TELEMETRY = "1";
process.env.DO_NOT_TRACK = "1";
