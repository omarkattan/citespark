// Keep the test server, PostgreSQL and browser driver reachable only on loopback.
import net from 'node:net';
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
 const opts=Array.isArray(args[0])?args[0][0]:args[0];
 const host=typeof opts==='object'?opts.host:args[1];
 if(typeof host==='string' && !['localhost','127.0.0.1','::1','[::1]'].includes(host)){
   throw Error('External connection disabled on staging');
 }
 return connect.apply(this,args);
};
