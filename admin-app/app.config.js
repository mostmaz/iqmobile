// app.json is the config. This only adds the sub-path the browser build is
// served under, and only for that build (scripts/build-web.sh sets the
// variable), so the phone builds never see it.
module.exports = ({ config }) => (process.env.WEB_BASE_PATH
  ? { ...config, experiments: { ...config.experiments, baseUrl: process.env.WEB_BASE_PATH } }
  : config);
